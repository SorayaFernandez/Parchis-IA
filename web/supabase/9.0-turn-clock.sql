-- ═══════════════════════════════════════════════════════════════════════════════════════════
-- Parchís IA · Modo «Jugador humano contra tres personajes IA» · Plazo de 60 s del turno humano
-- INSTALADA en Supabase (la base es la misma para Preview y Production). Idempotente: volver a aplicar
-- este archivo solo la sustituye por la misma definición. Sin esta función, el servidor no juega nunca
-- por el humano (falla cerrado) y todo funciona como antes.
--
-- Por qué hace falta: el plazo se cuenta desde `updated_at` de la versión actual (lo fija
-- `games_guard` con `now()` al crear la partida y al confirmar cada acción; las reservas y
-- liberaciones lo conservan), y su vencimiento debe compararse con la hora de PostgreSQL. A través de
-- PostgREST no hay forma fiable de leer esa hora: las funciones de `pg_catalog` no se exponen, el
-- literal `'now'` de un filtro no admite desplazamientos («now - 60 s») y la cabecera `Date` es del
-- servidor HTTP, no de PostgreSQL. Deducirla de `processing_until - 20 s` acoplaría el plazo al de la
-- reserva. Esta función lo resuelve sin cambiar `games`, su guarda, sus permisos ni sus políticas.
--
-- `game_turn_clock(p_game, p_version, p_limit_ms)`: para la partida `p_game`, su versión actual, cuándo
-- vence la fase de esa versión (`updated_at + p_limit_ms`), la hora real de PostgreSQL al ejecutarse
-- (`clock_timestamp()`, NO `now()`, que es el inicio de la transacción) y si ha vencido.
-- `clock_timestamp()` se lee UNA sola vez (variable `v_now`) y ese mismo instante es `db_now` y el que
-- decide `expired`: nunca pueden contradecirse. Por usar `clock_timestamp()`, la función es VOLATILE.
-- `expired` solo puede ser verdadero si la versión actual es exactamente `p_version` (la que el servidor
-- ha leído o reservado): el vencimiento de una versión nunca se aplica a otra. Con otra versión,
-- `expired = false` y `game_version` dice cuál es (el servidor responde `version_conflict`). Ninguna fila
-- si falta algún parámetro, la partida no existe, la versión no es válida o el plazo no es razonable
-- (1 ms – 24 h). Solo devuelve lo necesario: ni el estado, ni la reserva, ni otras columnas.
-- Solo lectura (una única SELECT; funciona dentro de una transacción de solo lectura), `security invoker`
-- (se ejecuta con los permisos de quien llama: `service_role`, que ya puede leer `games`), `search_path`
-- vacío y nombres cualificados. Solo la ejecuta `service_role` (la clave secreta del servidor). Idempotente.
-- ═══════════════════════════════════════════════════════════════════════════════════════════

begin;

create or replace function public.game_turn_clock(p_game uuid, p_version integer, p_limit_ms integer)
returns table (
  game_version integer,
  deadline     timestamptz,
  db_now       timestamptz,
  expired      boolean
)
language plpgsql
volatile
security invoker
set search_path to ''
as $function$
declare
  -- Un único instante, leído una vez: el mismo para `db_now` y para `expired`.
  v_now constant timestamptz := clock_timestamp();
begin
  if p_game is null or p_version is null or p_limit_ms is null
     or p_version < 1 or p_limit_ms < 1 or p_limit_ms > 86400000 then
    return;
  end if;

  return query
    select g.version,
           g.updated_at + p_limit_ms * interval '1 millisecond',
           v_now,
           g.version = p_version and v_now >= g.updated_at + p_limit_ms * interval '1 millisecond'
      from public.games g
     where g.id = p_game;
end;
$function$;

comment on function public.game_turn_clock(uuid, integer, integer) is
  'Plazo del turno humano: versión actual, vencimiento de su fase, hora de PostgreSQL y si ha vencido. Solo service_role.';

-- Las funciones nuevas son ejecutables por PUBLIC por defecto, y en Supabase los privilegios por defecto del
-- esquema `public` las conceden además a anon y authenticated: se retira todo y se concede solo al servidor.
revoke all on function public.game_turn_clock(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.game_turn_clock(uuid, integer, integer) to service_role;

notify pgrst, 'reload schema';

commit;
