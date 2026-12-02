-- Pruebas de `purge_games` (9.1-cleanup.sql) en una sola sesión, sobre el esquema real de `games` y del chat.
-- SOLO PARA PRUEBAS LOCALES: lo ejecuta `run-cleanup-sql-tests.sh` sobre un PostgreSQL desechable. Deja en el
-- esquema `t` funciones auxiliares que usan también las pruebas de concurrencia (varias sesiones).

\set ON_ERROR_STOP 1
\set QUIET 1
\o /dev/null

create schema t;

create function t.check(ok boolean, what text) returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'FALLA: %', what; end if;
  raise notice 'OK: %', what;
end;
$$;

-- Partida con una antigüedad dada (sin pasar por la guarda: solo para preparar casos).
create function t.mk(p_id uuid, p_status text, p_age interval) returns void language plpgsql as $$
begin
  alter table public.games disable trigger games_guard;
  insert into public.games (id, state, created_at, updated_at, finished_at)
  values (p_id, jsonb_build_object('status', p_status), now() - p_age, now() - p_age,
          case when p_status = 'finished' then now() - p_age end);
  alter table public.games enable trigger games_guard;
end;
$$;

-- Reserva de turno con un vencimiento dado (vigente o caducada).
create function t.turn_lease(p_id uuid, p_until timestamptz) returns void language plpgsql as $$
begin
  alter table public.games disable trigger games_guard;
  update public.games set lock_token = gen_random_uuid(), processing_until = p_until where id = p_id;
  alter table public.games enable trigger games_guard;
end;
$$;

-- Chat de la partida: cola (v2–v4), dos mensajes y estado; con reserva del chat hasta `p_until` (o sin ella).
create function t.fill(p_id uuid, p_until timestamptz default null) returns void language plpgsql as $$
begin
  insert into public.game_chat_queue (game_id, version, events, state)
  select p_id, v, '[]', '{"status":"playing"}' from generate_series(2, 4) as v;
  insert into public.game_messages (game_id, version, seq, character_id, trigger, text)
  values (p_id, 1, 0, 'ai-blue', 'ambient', '¡Hola a todos!'), (p_id, 2, 0, 'ai-pink', 'capture', '¡A casa!');
  insert into public.game_chat (game_id, lock_token, locked_until, locked_through)
  values (p_id, case when p_until is not null then gen_random_uuid() end, p_until, case when p_until is not null then 4 end);
end;
$$;

-- Filas de una partida en las cuatro tablas: «partida/cola/mensajes/chat».
create function t.rows(p_id uuid) returns text language sql as $$
  select format('%s/%s/%s/%s',
    (select count(*) from public.games where id = p_id),
    (select count(*) from public.game_chat_queue where game_id = p_id),
    (select count(*) from public.game_messages where game_id = p_id),
    (select count(*) from public.game_chat where game_id = p_id));
$$;

-- Resultado de una limpieza como texto «terminadas/abandonadas/saltadas».
create function t.purge(p_limit integer default 500) returns text language sql as $$
  select format('%s/%s/%s', deleted_finished, deleted_abandoned, skipped) from public.purge_games(p_limit);
$$;

-- ─── L1. Qué se borra y qué no (límites de 1 h y 24 h) ───────────────────────────────────────────────
select t.mk('11111111-0000-4000-8000-000000000001', 'finished', interval '61 minutes');
select t.mk('11111111-0000-4000-8000-000000000002', 'finished', interval '59 minutes');
select t.mk('11111111-0000-4000-8000-000000000003', 'playing',  interval '25 hours');
select t.mk('11111111-0000-4000-8000-000000000004', 'playing',  interval '23 hours');
select t.mk('11111111-0000-4000-8000-000000000005', 'playing',  interval '1 minute');
do $$ begin
  perform t.check(t.purge() = '1/1/0', 'L1 borra la terminada hace 61 min y la abandonada hace 25 h');
  perform t.check(t.rows('11111111-0000-4000-8000-000000000001') = '0/0/0/0', 'L1 terminada hace 61 min: borrada');
  perform t.check(t.rows('11111111-0000-4000-8000-000000000003') = '0/0/0/0', 'L1 en juego sin jugadas en 25 h: borrada');
  perform t.check(t.rows('11111111-0000-4000-8000-000000000002') like '1/%', 'L1 terminada hace 59 min: se conserva');
  perform t.check(t.rows('11111111-0000-4000-8000-000000000004') like '1/%', 'L1 en juego hace 23 h: se conserva');
  perform t.check(t.rows('11111111-0000-4000-8000-000000000005') like '1/%', 'L1 partida activa: se conserva');
  perform t.check(t.purge() = '0/0/0', 'L1 una segunda limpieza no borra nada más (idempotente)');
end $$;

-- ─── L2. Reserva de turno ────────────────────────────────────────────────────────────────────────────
select t.mk('22222222-0000-4000-8000-000000000001', 'playing', interval '25 hours');
select t.turn_lease('22222222-0000-4000-8000-000000000001', clock_timestamp() + interval '20 seconds');
select t.mk('22222222-0000-4000-8000-000000000002', 'playing', interval '25 hours');
select t.turn_lease('22222222-0000-4000-8000-000000000002', clock_timestamp() - interval '1 second');
do $$ begin
  perform t.check(t.purge() = '0/1/0', 'L2 solo se borra la de la reserva de turno caducada');
  perform t.check(t.rows('22222222-0000-4000-8000-000000000001') like '1/%', 'L2 reserva de turno vigente: se conserva aunque sea antigua');
  perform t.check(t.rows('22222222-0000-4000-8000-000000000002') = '0/0/0/0', 'L2 reserva de turno caducada: se borra');
end $$;

-- L2b. Un lock_token sin processing_until no puede existir (CHECK) y la condición nunca lo trataría como libre.
do $$ begin
  -- Defensa 1: la guarda conserva el plazo al mantener el token (el UPDATE no lo deja a NULL).
  update public.games set processing_until = null where id = '22222222-0000-4000-8000-000000000001';
  perform t.check((select processing_until is not null from public.games where id = '22222222-0000-4000-8000-000000000001'),
                  'L2b games_guard no deja processing_until a NULL con un lock_token');
  -- Defensa 2: aun sin la guarda, la restricción games_lock_consistent lo rechaza.
  alter table public.games disable trigger games_guard;
  begin
    update public.games set processing_until = null where id = '22222222-0000-4000-8000-000000000001';
    raise exception 'FALLA: se aceptó lock_token sin processing_until';
  exception when check_violation then
    raise notice 'OK: L2b la restricción games_lock_consistent impide lock_token sin processing_until';
  end;
  alter table public.games enable trigger games_guard;
  -- La condición de «turno libre» de purge_games, evaluada con cada combinación.
  perform t.check((select (tok is null or (pu is not null and pu < clock_timestamp()))
                     from (values (null::uuid, null::timestamptz)) as v(tok, pu)), 'L2b sin reserva: libre');
  perform t.check((select coalesce(tok is null or (pu is not null and pu < clock_timestamp()), false) = false
                     from (values (gen_random_uuid(), null::timestamptz)) as v(tok, pu)), 'L2b lock_token con processing_until NULL: nunca libre');
  perform t.check((select coalesce(tok is null or (pu is not null and pu < clock_timestamp()), false) = false
                     from (values (gen_random_uuid(), clock_timestamp() + interval '5 seconds')) as v(tok, pu)), 'L2b reserva vigente: no libre');
end $$;
update public.games set lock_token = null, processing_until = null where id = '22222222-0000-4000-8000-000000000001';
select t.purge();  -- limpia la de L2 para los casos siguientes

-- ─── L3. Reserva del chat ────────────────────────────────────────────────────────────────────────────
select t.mk('33333333-0000-4000-8000-000000000001', 'finished', interval '2 hours');
select t.fill('33333333-0000-4000-8000-000000000001', clock_timestamp() + interval '30 seconds');
select t.mk('33333333-0000-4000-8000-000000000002', 'finished', interval '2 hours');
select t.fill('33333333-0000-4000-8000-000000000002', clock_timestamp() - interval '1 second');
select t.mk('33333333-0000-4000-8000-000000000003', 'finished', interval '2 hours');  -- sin fila de chat
do $$ begin
  perform t.check(t.purge() = '2/0/1', 'L3 se salta la de la reserva del chat vigente y se borran las otras dos');
  perform t.check(t.rows('33333333-0000-4000-8000-000000000001') = '1/3/2/1', 'L3 reserva del chat vigente: se conserva con todo su chat');
  perform t.check(t.rows('33333333-0000-4000-8000-000000000002') = '0/0/0/0', 'L3 reserva del chat caducada: se borra con su chat');
  perform t.check(t.rows('33333333-0000-4000-8000-000000000003') = '0/0/0/0', 'L3 sin fila de chat: se borra');
end $$;
delete from public.game_chat where game_id = '33333333-0000-4000-8000-000000000001';
select t.purge();

-- ─── L4. Cascada solo sobre la partida borrada ──────────────────────────────────────────────────────
select t.mk('44444444-0000-4000-8000-00000000000a', 'playing', interval '30 hours');
select t.fill('44444444-0000-4000-8000-00000000000a');
select t.mk('44444444-0000-4000-8000-00000000000b', 'playing', interval '1 hour');
select t.fill('44444444-0000-4000-8000-00000000000b');
do $$
declare before_b text := t.rows('44444444-0000-4000-8000-00000000000b');
begin
  perform t.check(t.rows('44444444-0000-4000-8000-00000000000a') = '1/3/2/1', 'L4 la partida A (antigua) tiene cola, mensajes y chat');
  perform t.check(t.purge() = '0/1/0', 'L4 se borra solo A');
  perform t.check(t.rows('44444444-0000-4000-8000-00000000000a') = '0/0/0/0', 'L4 A: sin partida, cola, mensajes ni chat');
  perform t.check(t.rows('44444444-0000-4000-8000-00000000000b') = before_b and before_b = '1/3/2/1', 'L4 B: intacta');
  perform t.check((select count(*) from public.game_messages m where not exists (select 1 from public.games g where g.id = m.game_id))
                + (select count(*) from public.game_chat c where not exists (select 1 from public.games g where g.id = c.game_id))
                + (select count(*) from public.game_chat_queue q where not exists (select 1 from public.games g where g.id = q.game_id)) = 0,
                  'L4 sin huérfanos en las tablas del chat');
end $$;

-- ─── L5. Límite por ejecución: las más antiguas primero ─────────────────────────────────────────────
select t.mk(('55555555-0000-4000-8000-00000000000' || n)::uuid, 'playing', make_interval(hours => 24 + n)) from generate_series(1, 5) as n;
do $$ begin
  perform t.check(t.purge(2) = '0/2/0', 'L5 con p_limit 2, borra 2');
  perform t.check(t.rows('55555555-0000-4000-8000-000000000005') = '0/0/0/0' and t.rows('55555555-0000-4000-8000-000000000004') = '0/0/0/0',
                  'L5 primero las más antiguas');
  perform t.check(t.purge(2) = '0/2/0' and t.purge(2) = '0/1/0' and t.purge(2) = '0/0/0', 'L5 el resto en las ejecuciones siguientes');
end $$;

-- ─── L6. Parámetros ─────────────────────────────────────────────────────────────────────────────────
do $$
declare p integer;
begin
  foreach p in array array[null, 0, -1, 5001] loop
    begin
      perform public.purge_games(p);
      raise exception 'FALLA: p_limit % aceptado', p;
    exception when invalid_parameter_value then
      raise notice 'OK: L6 p_limit % rechazado (22023)', coalesce(p::text, 'NULL');
    end;
  end loop;
end $$;

-- ─── L7. Permisos y definición ──────────────────────────────────────────────────────────────────────
do $$
declare p record;
begin
  select pr.proowner::regrole::text as owner, pr.prosecdef, pr.provolatile, pr.proconfig,
         coalesce(pr.proacl, acldefault('f', pr.proowner)) as acl
    into p from pg_proc pr where pr.oid = 'public.purge_games(integer)'::regprocedure;
  -- PUBLIC es el grantee 0 en el ACL (has_function_privilege('public', …) no sirve: no es un rol).
  perform t.check(not exists (select 1 from aclexplode(p.acl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'), 'L7 PUBLIC no la ejecuta');
  perform t.check(not has_function_privilege('anon', 'public.purge_games(integer)', 'execute'), 'L7 anon no');
  perform t.check(not has_function_privilege('authenticated', 'public.purge_games(integer)', 'execute'), 'L7 authenticated no');
  perform t.check(not has_function_privilege('service_role', 'public.purge_games(integer)', 'execute'), 'L7 service_role no');
  perform t.check(has_function_privilege(p.owner, 'public.purge_games(integer)', 'execute'), 'L7 su propietario (' || p.owner || ') sí: es quien programa pg_cron');
  perform t.check(not p.prosecdef and p.provolatile = 'v' and p.proconfig = array['search_path=""'], 'L7 security invoker, volatile y search_path vacío');
  perform t.check(not has_table_privilege('service_role', 'public.games', 'DELETE')
                  and not has_table_privilege('anon', 'public.games', 'DELETE')
                  and not has_table_privilege('authenticated', 'public.games', 'DELETE'), 'L7 la aplicación sigue sin DELETE en games');
end $$;

do $$
begin
  set local role service_role;
  begin
    perform public.purge_games(1);
    raise exception 'FALLA: service_role pudo ejecutar purge_games';
  exception when insufficient_privilege then
    raise notice 'OK: L7 service_role recibe 42501 al llamarla';
  end;
end $$;

do $$ begin raise notice 'PRUEBAS DE purge_games (UNA SESIÓN) COMPLETADAS'; end; $$;
