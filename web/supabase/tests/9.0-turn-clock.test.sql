-- Pruebas de `game_turn_clock` (9.0-turn-clock.sql) sobre el esquema real de `games` (6.1-games.sql).
-- SOLO PARA PRUEBAS LOCALES: lo ejecuta `run-turn-clock-sql-tests.sh` sobre un PostgreSQL desechable.
-- Comprueba que el plazo se cuenta desde `updated_at` de la versión actual (que reservas y liberaciones no
-- cambian y cada confirmación renueva), que el vencimiento se compara con la hora de PostgreSQL (con el
-- límite exacto), los casos sin filas y los permisos.

\set ON_ERROR_STOP 1
\set QUIET 1

create function pg_temp.check(ok boolean, what text) returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'FALLA: %', what; end if;
  raise notice 'OK: %', what;
end;
$$;

-- Fija `updated_at` sin pasar por la guarda (solo para preparar los casos de vencimiento).
create function pg_temp.set_updated_at(g uuid, at timestamptz) returns void language plpgsql as $$
begin
  alter table public.games disable trigger games_guard;
  update public.games set updated_at = at where id = g;
  alter table public.games enable trigger games_guard;
end;
$$;

insert into public.games (id, state) values ('eeeeeeee-0000-4000-8000-000000000001', '{"status":"playing"}');
create temp table phase as select updated_at as at from public.games where id = 'eeeeeeee-0000-4000-8000-000000000001';
grant select on phase to service_role;

-- C1. Partida recién creada: versión 1, plazo desde su creación, sin vencer.
do $$
declare c record; g uuid := 'eeeeeeee-0000-4000-8000-000000000001';
begin
  set local role service_role;
  select * into c from public.game_turn_clock(g, 1, 60000);
  perform pg_temp.check(c.game_version = 1, 'C1 versión actual');
  perform pg_temp.check(c.deadline = (select at from phase) + interval '60 seconds', 'C1 vence 60 s después de updated_at');
  perform pg_temp.check(c.db_now >= now() and c.db_now <= clock_timestamp() and c.db_now >= (select at from phase), 'C1 hora real de PostgreSQL (entre el inicio de la transacción y ahora)');
  perform pg_temp.check(c.expired = false, 'C1 aún no ha vencido');
end;
$$;

select pg_sleep(0.05);

-- C2. Reservar y liberar no cambian el inicio de la fase (recargar u otra pestaña no reinician el plazo).
do $$
declare c record; g uuid := 'eeeeeeee-0000-4000-8000-000000000001';
begin
  set local role service_role;
  update public.games set lock_token = '11111111-0000-4000-8000-000000000001' where id = g;
  select * into c from public.game_turn_clock(g, 1, 60000);
  perform pg_temp.check(c.deadline = (select at from phase) + interval '60 seconds', 'C2 la reserva conserva el plazo');
  update public.games set lock_token = null where id = g;
  select * into c from public.game_turn_clock(g, 1, 60000);
  perform pg_temp.check(c.deadline = (select at from phase) + interval '60 seconds' and c.game_version = 1, 'C2 la liberación también');
end;
$$;

-- C3. Confirmar una acción (versión + 1) empieza una fase nueva con su propio plazo.
do $$
declare c record; g uuid := 'eeeeeeee-0000-4000-8000-000000000001';
begin
  set local role service_role;
  update public.games set lock_token = '11111111-0000-4000-8000-000000000002' where id = g;
  update public.games set version = 2, state = '{"status":"playing","v":2}', last_action = '{"type":"roll"}',
         lock_token = '11111111-0000-4000-8000-000000000002' where id = g;
  select * into c from public.game_turn_clock(g, 2, 60000);
  perform pg_temp.check(c.game_version = 2, 'C3 versión nueva');
  perform pg_temp.check(c.deadline = now() + interval '60 seconds' and now() > (select at from phase), 'C3 la fase nueva empieza al confirmar');
  perform pg_temp.check(not c.expired, 'C3 plazo completo de nuevo');
end;
$$;

-- C4. Vencimiento con la hora real de PostgreSQL (clock_timestamp()), no con la del inicio de la transacción.
do $$
declare c record; g uuid := 'eeeeeeee-0000-4000-8000-000000000001';
begin
  -- Con now() (inicio de esta transacción) aún no habría vencido; con la hora real, sí.
  perform pg_temp.set_updated_at(g, now() - interval '60 seconds' + interval '100 milliseconds');
  perform pg_sleep(0.2);
  set local role service_role;
  select * into c from public.game_turn_clock(g, 2, 60000);
  perform pg_temp.check(c.db_now > now() + interval '150 milliseconds', 'C4 db_now es la hora real (clock_timestamp), no now()');
  perform pg_temp.check(c.expired, 'C4 vencido con la hora real aunque con now() no lo estaría');
end;
$$;

do $$
declare c record; g uuid := 'eeeeeeee-0000-4000-8000-000000000001';
begin
  perform pg_temp.set_updated_at(g, clock_timestamp() - interval '59 seconds');
  set local role service_role;
  select * into c from public.game_turn_clock(g, 2, 60000);
  perform pg_temp.check(not c.expired and c.deadline > c.db_now, 'C4 a 1 s del plazo: sin vencer');
  select * into c from public.game_turn_clock(g, 2, 120000);
  perform pg_temp.check(not c.expired, 'C4 el plazo lo da quien llama (120 s: sin vencer)');
end;
$$;

-- C4a. Límite exacto y mismo instante: alrededor del vencimiento, cada llamada cumple
-- `expired = (db_now >= deadline)` (un único clock_timestamp() para los dos). Se muestrea hasta cruzar el
-- límite: la última sin vencer está antes del plazo y la primera vencida, en el plazo o después.
do $$
declare
  c record; g uuid := 'eeeeeeee-0000-4000-8000-000000000001';
  samples integer := 0; before_seen boolean := false; after_seen boolean := false;
  last_before timestamptz; first_after timestamptz; dl timestamptz;
begin
  perform pg_temp.set_updated_at(g, clock_timestamp() - interval '60 seconds' + interval '20 milliseconds');
  set local role service_role;
  loop
    select * into c from public.game_turn_clock(g, 2, 60000);
    samples := samples + 1;
    dl := c.deadline;
    if c.expired is distinct from (c.db_now >= c.deadline) then
      raise exception 'FALLA: expired (%) no corresponde a db_now (%) frente a deadline (%)', c.expired, c.db_now, c.deadline;
    end if;
    if c.expired then
      after_seen := true; first_after := c.db_now; exit;
    end if;
    before_seen := true; last_before := c.db_now;
    exit when samples > 1000000;
  end loop;
  perform pg_temp.check(before_seen and after_seen, format('C4a cruza el límite (%s muestras)', samples));
  perform pg_temp.check(samples > 10, 'C4a muestras antes del plazo');
  perform pg_temp.check(last_before < dl and first_after >= dl, 'C4a última sin vencer < plazo <= primera vencida');
  perform pg_temp.check(first_after - last_before < interval '5 milliseconds', 'C4a el cambio ocurre en el plazo exacto (resolución < 5 ms)');
end;
$$;

do $$
declare c record; g uuid := 'eeeeeeee-0000-4000-8000-000000000001';
begin
  perform pg_temp.set_updated_at(g, now() - interval '10 minutes');
  set local role service_role;
  select * into c from public.game_turn_clock(g, 2, 60000);
  perform pg_temp.check(c.expired and c.db_now >= c.deadline, 'C4 partida reabierta mucho después: vencido');
end;
$$;

-- C4b. La versión: el vencimiento de una versión nunca se aplica a otra.
do $$
declare c record; g uuid := 'eeeeeeee-0000-4000-8000-000000000001';
begin
  perform pg_temp.set_updated_at(g, now() - interval '10 minutes');
  set local role service_role;
  select * into c from public.game_turn_clock(g, 1, 60000);
  perform pg_temp.check(c.game_version = 2 and not c.expired, 'C4b versión antigua: no vencido y devuelve la actual');
  select * into c from public.game_turn_clock(g, 3, 60000);
  perform pg_temp.check(c.game_version = 2 and not c.expired, 'C4b versión futura: no vencido');
  select * into c from public.game_turn_clock(g, 2, 60000);
  perform pg_temp.check(c.expired, 'C4b versión actual: vencido');
end;
$$;

-- C4c. Solo devuelve lo necesario: cuatro columnas.
do $$
declare cols text;
begin
  select string_agg(a, ',' order by o) into cols
    from pg_proc p, unnest(p.proargnames, p.proargmodes) with ordinality as x(a, m, o)
   where p.oid = 'public.game_turn_clock(uuid, integer, integer)'::regprocedure and m = 't';
  perform pg_temp.check(cols = 'game_version,deadline,db_now,expired', 'C4c columnas: ' || cols);
end;
$$;

-- C5. Sin filas: partida inexistente o plazo fuera de rango.
do $$
declare n integer; g uuid := 'eeeeeeee-0000-4000-8000-000000000001';
begin
  set local role service_role;
  select count(*) into n from public.game_turn_clock('eeeeeeee-0000-4000-8000-0000000000ff', 1, 60000);
  perform pg_temp.check(n = 0, 'C5 partida inexistente: ninguna fila');
  select count(*) into n from (
    select * from public.game_turn_clock(null, 2, 60000)
    union all select * from public.game_turn_clock(g, null, 60000)
    union all select * from public.game_turn_clock(g, 2, null)) x;
  perform pg_temp.check(n = 0, 'C5 parámetros nulos: ninguna fila');
  select count(*) into n from public.game_turn_clock(g, 0, 60000);
  perform pg_temp.check(n = 0, 'C5 versión 0: ninguna fila');
  select count(*) into n from public.game_turn_clock(g, 2, 0);
  perform pg_temp.check(n = 0, 'C5 plazo 0: ninguna fila');
  select count(*) into n from public.game_turn_clock(g, 2, 86400001);
  perform pg_temp.check(n = 0, 'C5 plazo de más de 24 h: ninguna fila');
  select count(*) into n from public.game_turn_clock(g, 2, 86400000);
  perform pg_temp.check(n = 1, 'C5 plazo de 24 h: una fila');
end;
$$;

-- C6. Permisos y definición: solo service_role; volátil, security invoker y search_path vacío.
do $$
declare p record;
begin
  perform pg_temp.check(has_function_privilege('service_role', 'public.game_turn_clock(uuid, integer, integer)', 'execute'), 'C6 service_role la ejecuta');
  perform pg_temp.check(not has_function_privilege('anon', 'public.game_turn_clock(uuid, integer, integer)', 'execute'), 'C6 anon no');
  perform pg_temp.check(not has_function_privilege('authenticated', 'public.game_turn_clock(uuid, integer, integer)', 'execute'), 'C6 authenticated no');
  select provolatile, prosecdef, proconfig into p from pg_proc where oid = 'public.game_turn_clock(uuid, integer, integer)'::regprocedure;
  perform pg_temp.check(p.provolatile = 'v', 'C6 VOLATILE (usa clock_timestamp())');
  perform pg_temp.check(not p.prosecdef, 'C6 security invoker');
  perform pg_temp.check(
    (select array_length(regexp_split_to_array(prosrc, 'clock_timestamp\(\)'), 1) - 1 from pg_proc
      where oid = 'public.game_turn_clock(uuid, integer, integer)'::regprocedure) = 1,
    'C6 clock_timestamp() se llama una sola vez (un único instante para db_now y expired)');
  perform pg_temp.check(
    (select prosrc !~* '\m(now|statement_timestamp|transaction_timestamp)\s*\(' and prosrc !~* 'current_timestamp' from pg_proc
      where oid = 'public.game_turn_clock(uuid, integer, integer)'::regprocedure),
    'C6 sin now(), current_timestamp ni otras horas de la transacción');
  perform pg_temp.check(
    (select prosrc !~* '\m(insert|update|delete|merge|truncate|alter|create|drop|grant|revoke)\M' from pg_proc
      where oid = 'public.game_turn_clock(uuid, integer, integer)'::regprocedure),
    'C6 el cuerpo no contiene órdenes que escriban');
  perform pg_temp.check(p.proconfig = array['search_path=""'], 'C6 search_path vacío');
  perform pg_temp.check((select count(*) from pg_proc where proname = 'game_turn_clock') = 1, 'C6 una sola versión de la función');
  perform pg_temp.check(not has_function_privilege('public', 'public.game_turn_clock(uuid, integer, integer)', 'execute'), 'C6 PUBLIC no');
end;
$$;

do $$
begin
  set local role anon;
  begin
    perform public.game_turn_clock('eeeeeeee-0000-4000-8000-000000000001', 2, 60000);
    raise exception 'FALLA: anon pudo ejecutar game_turn_clock';
  exception when insufficient_privilege then
    raise notice 'OK: C6 anon recibe 42501 al llamarla';
  end;
end;
$$;

-- C7. La función no cambia nada: la partida sigue igual tras llamarla.
do $$
declare before record; after record; g uuid := 'eeeeeeee-0000-4000-8000-000000000001';
begin
  select version, updated_at, lock_token, state into before from public.games where id = g;
  set local role service_role;
  perform public.game_turn_clock(g, 2, 60000);
  reset role;
  select version, updated_at, lock_token, state into after from public.games where id = g;
  perform pg_temp.check(before is not distinct from after, 'C7 solo lectura');
end;
$$;

-- C8. No escribe: funciona dentro de una transacción de solo lectura (cualquier escritura fallaría con 25006).
begin transaction read only;
set local role service_role;
select pg_temp.check((select count(*) from public.game_turn_clock('eeeeeeee-0000-4000-8000-000000000001', 2, 60000)) = 1,
                     'C8 se ejecuta en una transacción de solo lectura');
commit;

do $$ begin raise notice 'PRUEBAS DE game_turn_clock COMPLETADAS'; end; $$;
