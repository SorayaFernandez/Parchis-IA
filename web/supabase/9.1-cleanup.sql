-- ═══════════════════════════════════════════════════════════════════════════════════════════
-- Parchís IA · Limpieza automática de partidas (`purge_games`)
-- INSTALADA en Supabase y PROGRAMADA con pg_cron (trabajo `parchis-purge-games`, cada 10 minutos). La base
-- es la misma para Preview y Production: la limpieza afecta a las partidas de los dos entornos. Idempotente.
-- Se aplica después de `6.1-games.sql` y `8.2a-chat.sql`. Este archivo no programa nada: la programación con
-- pg_cron está al final, comentada, como referencia.
--
-- Borra las partidas terminadas hace más de 1 h y las que siguen en juego sin ninguna jugada confirmada en
-- 24 h. Su chat (cola, mensajes y estado) se borra con ellas por ON DELETE CASCADE. Nunca borra una partida
-- con una operación de turno o de chat en curso o reservada. No concede DELETE a la aplicación ni la hace
-- ejecutable por anon, authenticated ni service_role: solo su propietario (y pg_cron, como ese propietario).
--
-- ─── Bloqueos de las operaciones normales (orden real, según 6.1-games.sql y 8.2a-chat.sql) ──────────
--   · Turno (reservar, liberar, confirmar): UPDATE de la fila de `games` (bloqueo FOR NO KEY UPDATE). Al
--     confirmar, el trigger `games_chat_enqueue` inserta en `game_chat_queue` (su FK toma FOR KEY SHARE de la
--     misma fila de `games`, ya bloqueada por esa transacción).
--   · chat_claim: [INSERT en `game_chat` si no existe → FK: FOR KEY SHARE en `games`] → UPDATE de `game_chat`
--     → UPDATE de filas de `game_chat_queue`.
--   · chat_commit: SELECT … FOR UPDATE de `game_chat` → INSERT en `game_messages` (FK: FOR KEY SHARE en
--     `games`) → DELETE de filas de `game_chat_queue` → UPDATE de `game_chat`.
--   · chat_release: UPDATE de `game_chat`. Bienvenida: INSERT en `game_messages` (FK: FOR KEY SHARE en `games`).
-- La limpieza bloquea `games` (FOR UPDATE, que choca con FOR KEY SHARE) y después `game_chat`: el orden
-- contrario al de chat_commit. Con bloqueos que esperan, eso es un interbloqueo REAL (comprobado: PostgreSQL
-- aborta una de las dos con «deadlock detected»; `lock_timeout` no lo evita). Por eso:
--   1. La limpieza NUNCA espera a un bloqueo de las operaciones normales: `games` y `game_chat` se toman con
--      FOR UPDATE SKIP LOCKED. Si cualquiera está en uso (también un FOR KEY SHARE de una inserción hija en
--      curso), esa partida se salta. Sin esperas de la limpieza no puede haber ciclo.
--   2. Cada partida se trata en una SUBTRANSACCIÓN: si se salta, se deshace y se liberan al momento los
--      bloqueos que se hubieran tomado (comprobado), así chat_commit o una jugada no esperan al final de la
--      limpieza. Solo las partidas borradas quedan bloqueadas hasta su confirmación (y ya no existen).
--   3. Las condiciones se vuelven a comprobar con las filas bloqueadas (hora real: clock_timestamp()):
--      ni reserva de turno vigente ni reserva de chat vigente. Mientras la limpieza tiene la fila de `games`,
--      nadie puede reservar el turno (necesita esa fila) ni crear la fila de `game_chat` o insertar hijos
--      (su FK necesita FOR KEY SHARE, que espera); y con la fila de `game_chat` nadie puede reservar el chat.
--      Una operación que empiece mientras tanto espera y, tras el borrado, no encuentra la partida (0 filas o
--      error de FK): nunca se crea una reserva sobre una partida borrada ni se pierde una ya creada.
--   4. `lock_timeout` (2 s) solo como red de seguridad para las esperas del borrado en cascada (que con lo
--      anterior no deberían darse): si salta, esa partida se salta (no se aborta toda la limpieza).
-- Las operaciones normales del juego y del chat NO cambian.
-- ═══════════════════════════════════════════════════════════════════════════════════════════

begin;

create or replace function public.purge_games(p_limit integer default 500)
returns table (deleted_finished integer, deleted_abandoned integer, skipped integer)
language plpgsql
volatile
security invoker
set search_path to ''
as $function$
declare
  v_id          uuid;
  v_status      text;
  v_chat_token  uuid;
  v_chat_until  timestamptz;
  v_finished    integer := 0;
  v_abandoned   integer := 0;
  v_skipped     integer := 0;
begin
  if p_limit is null or p_limit < 1 or p_limit > 5000 then
    raise exception 'purge_games: p_limit fuera de rango (1–5000)' using errcode = '22023';
  end if;

  -- Una sola limpieza a la vez: si ya hay otra en marcha, esta no hace nada.
  if not pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('parchis.purge_games', 0)) then
    return query select 0, 0, 0;
    return;
  end if;

  -- Red de seguridad (ver la cabecera): ninguna espera larga dentro de la limpieza.
  perform pg_catalog.set_config('lock_timeout', '2s', true);

  -- Candidatas (sin bloquear): las más antiguas primero. Cada una se vuelve a comprobar ya bloqueada.
  for v_id in
    select g.id
      from public.games as g
     where (   (g.status = 'finished'
                and g.finished_at < pg_catalog.now() - interval '1 hour'
                and g.updated_at  < pg_catalog.now() - interval '1 hour')
            or (g.status = 'playing'
                and g.updated_at  < pg_catalog.now() - interval '24 hours'))
       and (g.lock_token is null or (g.processing_until is not null and g.processing_until < pg_catalog.clock_timestamp()))
     order by g.updated_at
     limit p_limit
  loop
    begin  -- subtransacción: si la partida se salta, se deshace y suelta sus bloqueos
      -- 1. La partida: bloqueada sin esperar y con todas las condiciones otra vez (sin reserva de turno vigente;
      --    un lock_token sin processing_until nunca se considera libre).
      select g.status into v_status
        from public.games as g
       where g.id = v_id
         and (   (g.status = 'finished'
                  and g.finished_at < pg_catalog.now() - interval '1 hour'
                  and g.updated_at  < pg_catalog.now() - interval '1 hour')
              or (g.status = 'playing'
                  and g.updated_at  < pg_catalog.now() - interval '24 hours'))
         and (g.lock_token is null or (g.processing_until is not null and g.processing_until < pg_catalog.clock_timestamp()))
         for update skip locked;
      if not found then
        raise sqlstate 'PZ001';  -- en uso por otra operación, ya no es candidata o ya no existe
      end if;

      -- 2. Su chat: bloqueado sin esperar. Sin fila, no hay chat (y nadie puede crearla mientras tenemos la
      --    partida). Con la fila en uso (chat_claim, chat_commit o chat_release en curso), se salta.
      select c.lock_token, c.locked_until into v_chat_token, v_chat_until
        from public.game_chat as c
       where c.game_id = v_id
         for update skip locked;
      if not found then
        if exists (select 1 from public.game_chat as c where c.game_id = v_id) then
          raise sqlstate 'PZ001';  -- fila del chat bloqueada por otra operación
        end if;
      elsif v_chat_token is not null
            and (v_chat_until is null or v_chat_until >= pg_catalog.clock_timestamp()) then
        raise sqlstate 'PZ001';    -- reserva del chat vigente (o incompleta: nunca se considera libre)
      end if;

      -- 3. Borrar: la cola, los mensajes y el estado del chat se van con ella (ON DELETE CASCADE).
      delete from public.games as g where g.id = v_id;
      if v_status = 'finished' then
        v_finished := v_finished + 1;
      else
        v_abandoned := v_abandoned + 1;
      end if;
    exception
      when sqlstate 'PZ001' or lock_not_available or deadlock_detected then
        v_skipped := v_skipped + 1;
    end;
  end loop;

  return query select v_finished, v_abandoned, v_skipped;
end;
$function$;

comment on function public.purge_games(integer) is
  'Limpieza: terminadas > 1 h y en juego sin jugadas en 24 h, sin reservas de turno ni de chat. Solo su propietario (pg_cron).';

-- Las funciones nuevas son ejecutables por PUBLIC y, en Supabase, por anon/authenticated/service_role
-- (privilegios por defecto): se retira todo. El propietario conserva EXECUTE.
revoke all on function public.purge_games(integer) from public, anon, authenticated, service_role;

commit;

-- ═══════════════════════════════════════════════════════════════════════════════════════════
-- PROGRAMACIÓN CON pg_cron (APARTE; solo tras comprobar que la extensión está disponible y activarla,
-- p. ej. desde el panel de Supabase → Database → Extensions). Ejecutar como el propietario de la función
-- (`postgres` en el editor SQL de Supabase): pg_cron ejecuta cada trabajo como quien lo programó.
-- Idempotente: se desprograma la versión anterior (si existe) antes de volver a programar.
--
--   select cron.unschedule(jobid) from cron.job where jobname = 'parchis-purge-games';
--   select cron.schedule('parchis-purge-games', '*/10 * * * *', $$select * from public.purge_games(500)$$);
--
--   -- Historial de pg_cron (crece con cada ejecución): se conservan 7 días.
--   select cron.unschedule(jobid) from cron.job where jobname = 'parchis-purge-cron-history';
--   select cron.schedule('parchis-purge-cron-history', '17 3 * * *',
--     $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$);
--
-- Pausar:      select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'parchis-purge-games'), active := false);
-- Quitar:      select cron.unschedule('parchis-purge-games');  (y 'parchis-purge-cron-history')
-- Desinstalar: drop function if exists public.purge_games(integer);
-- ═══════════════════════════════════════════════════════════════════════════════════════════
