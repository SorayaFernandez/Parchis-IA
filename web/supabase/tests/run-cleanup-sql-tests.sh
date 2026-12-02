#!/usr/bin/env bash
# Pruebas de la limpieza de partidas (`purge_games`, 9.1-cleanup.sql) sobre un PostgreSQL 17 DESECHABLE en Docker.
# NO se conecta a Supabase. Uso (desde web/): bash supabase/tests/run-cleanup-sql-tests.sh
# Aplica supabase-stub.sql, 6.1-games.sql, 8.2a-chat.sql, 9.0-turn-clock.sql y 9.1-cleanup.sql (este, dos veces:
# idempotencia), ejecuta 9.1-cleanup.test.sql (una sesión) y después las pruebas de CONCURRENCIA con sesiones
# independientes: chat_claim, chat_commit, reservas de turno y dos limpiezas a la vez. Borra el contenedor al terminar.
# (La imagen no trae pg_cron: la programación se prueba en Supabase; aquí, la función.)
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
NAME="parchis-cleanup-sql-test-$$"
IMAGE="postgres:17-alpine"
TMP="$(mktemp -d)"
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT

docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=test "$IMAGE" >/dev/null
ready=0
for _ in $(seq 1 90); do
  if docker logs "$NAME" 2>&1 | grep -q "PostgreSQL init process complete" \
    && docker exec "$NAME" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
[ "$ready" -eq 1 ] || { echo "FALLA: PostgreSQL no arrancó a tiempo"; exit 1; }

psql_file() { docker exec -i "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -q -f - < "$1"; }
EXPECTED_NOISE='(NOTICE: |WARNING: +"wal_level" is insufficient|^HINT: +Set "wal_level")'
apply() {
  local file="$1" log status=0
  log="$(mktemp)"
  psql_file "$file" >"$log" 2>&1 || status=$?
  sed -E "/$EXPECTED_NOISE/d" "$log"
  rm -f "$log"
  if [ "$status" -ne 0 ]; then echo "FALLA: psql terminó con código $status al aplicar $(basename "$file")"; exit "$status"; fi
}

apply "$DIR/supabase-stub.sql"
apply "$DIR/../6.1-games.sql"
apply "$DIR/../8.2a-chat.sql"
apply "$DIR/../9.0-turn-clock.sql"
apply "$DIR/../9.1-cleanup.sql"   # 1.ª aplicación
apply "$DIR/../9.1-cleanup.sql"   # 2.ª aplicación: idempotencia
echo "9.1-cleanup.sql aplicado dos veces sin errores"

psql_file "$DIR/9.1-cleanup.test.sql" >"$TMP/single" 2>&1 || { cat "$TMP/single"; echo "FALLAN LAS PRUEBAS SQL"; exit 1; }
grep -E "OK: |COMPLETADAS" "$TMP/single" | sed -E 's/^.*NOTICE: +//'

# ─── Concurrencia entre sesiones ────────────────────────────────────────────────────────────────────
fail=0
q() { docker exec "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -qAt -c "$1"; }
bg() { docker exec "$NAME" psql -U postgres -qAt -c "$2" >"$TMP/$1" 2>&1 & }   # sesión en segundo plano
ms() { echo $(( ($(date +%s%N) - $1) / 1000000 )); }
check() { if [ "$2" = "$3" ]; then echo "OK: $1"; else echo "FALLA: $1 (esperado «$3», obtenido «$2»)"; fail=1; fi; }
fast() { if [ "$2" -lt 1000 ]; then echo "OK: $1 (${2} ms, sin esperar)"; else echo "FALLA: $1 esperó ${2} ms"; fail=1; fi; }
MSG='[{"version":2,"seq":0,"character_id":"ai-pink","trigger":"capture","reply_to_seq":null,"text":"¡A casa!","source":"local"}]'
queue() { q "insert into public.game_chat_queue (game_id, version, events, state) select '$1', v, '[]', '{\"status\":\"playing\"}' from generate_series(2, 4) v;" >/dev/null; }

# K1. chat_commit en curso (bloquea game_chat y, por la FK del mensaje, FOR KEY SHARE en games): la limpieza la
#     salta al momento; al terminar chat_commit (reserva liberada), la borra.
X="'aaaaaaaa-0000-4000-8000-000000000001'"
q "select t.mk($X, 'finished', interval '2 hours');" >/dev/null; queue "${X//\'/}"
bg k1 "begin; set local role service_role; select count(*) from public.chat_claim($X, 'cccccccc-0000-4000-8000-000000000001', 10, 25); select inserted from public.chat_commit($X, 'cccccccc-0000-4000-8000-000000000001', 4, '{}', '$MSG', 60); select pg_sleep(3); commit;"
sleep 1; s=$(date +%s%N); r=$(q "select t.purge();"); t=$(ms "$s")
check "K1a. con chat_commit en curso, la limpieza salta la partida" "$r" "0/0/1"; fast "K1b. la limpieza no espera a chat_commit" "$t"
wait
check "K1c. chat_commit termina bien (3 versiones del lote, 1 mensaje)" "$(tr '\n' ' ' < "$TMP/k1" | xargs)" "3 1"
check "K1d. después, con la reserva liberada, se borra con su chat" "$(q "select t.purge();")/$(q "select t.rows($X);")" "1/0/0/0/0/0/0"

# K2. La forma del interbloqueo con funciones reales: la limpieza ya ha borrado la partida (y la tiene bloqueada
#     hasta confirmar) y chat_claim / una inserción hija / una reserva de turno llegan entonces: esperan y, tras la
#     confirmación, no encuentran la partida. Ningún «deadlock detected» y ninguna reserva sobre una partida borrada.
Y="'aaaaaaaa-0000-4000-8000-000000000002'"
q "select t.mk($Y, 'playing', interval '30 hours'); insert into public.game_chat (game_id) values ($Y);" >/dev/null; queue "${Y//\'/}"
bg k2b "begin; select t.purge(); select pg_sleep(2); commit;"
sleep 0.7
bg k2claim "set role service_role; select count(*) from public.chat_claim($Y, 'cccccccc-0000-4000-8000-000000000002', 10, 25);"
bg k2msg "set role service_role; insert into public.game_messages (game_id, version, seq, character_id, trigger, text) values ($Y, 1, 1, 'ai-blue', 'ambient', 'Hola');"
bg k2turn "set role service_role; with u as (update public.games set lock_token = gen_random_uuid() where id = $Y returning 1) select count(*) from u;"
wait
check "K2a. la limpieza borró la partida" "$(head -1 "$TMP/k2b")" "0/1/0"
if grep -qE '^0$|violates foreign key constraint "game_chat_game_id_fkey"' "$TMP/k2claim"; then echo "OK: K2b. chat_claim posterior: sin reserva (0 filas o FK rechazada)"; else echo "FALLA: K2b. $(cat "$TMP/k2claim")"; fail=1; fi
if grep -q "violates foreign key constraint" "$TMP/k2msg"; then echo "OK: K2c. inserción hija posterior: rechazada por la FK"; else echo "FALLA: K2c. $(cat "$TMP/k2msg")"; fail=1; fi
check "K2d. reserva de turno posterior: 0 filas" "$(tail -1 "$TMP/k2turn")" "0"
check "K2e. nada de la partida quedó (sin reserva ni chat creados)" "$(q "select t.rows($Y);")" "0/0/0/0"
if cat "$TMP"/k2* | grep -qi deadlock; then echo "FALLA: K2f. interbloqueo"; fail=1; else echo "OK: K2f. ningún interbloqueo"; fi

# K3. chat_claim en curso y después su reserva vigente: la limpieza la salta (sin esperar) en los dos casos.
Z="'aaaaaaaa-0000-4000-8000-000000000003'"
q "select t.mk($Z, 'finished', interval '2 hours');" >/dev/null; queue "${Z//\'/}"
bg k3 "begin; set local role service_role; select count(*) from public.chat_claim($Z, 'cccccccc-0000-4000-8000-000000000003', 10, 25); select pg_sleep(2); commit;"
sleep 1; s=$(date +%s%N); r=$(q "select t.purge();"); t=$(ms "$s")
check "K3a. chat_claim en curso: se salta" "$r" "0/0/1"; fast "K3b. sin esperar a chat_claim" "$t"
wait
check "K3c. con la reserva del chat vigente ya confirmada: se salta" "$(q "select t.purge();")" "0/0/1"
q "update public.game_chat set locked_until = clock_timestamp() - interval '1 second' where game_id = $Z;" >/dev/null
check "K3d. con la reserva caducada: se borra" "$(q "select t.purge();")" "1/0/0"

# K4. Una partida saltada no queda bloqueada hasta el final de la limpieza (subtransacción deshecha).
W="'aaaaaaaa-0000-4000-8000-000000000004'"
q "select t.mk($W, 'finished', interval '2 hours'); insert into public.game_chat (game_id) values ($W);" >/dev/null
bg k4a "begin; select 1 from public.game_chat where game_id = $W for update; select pg_sleep(4); commit;"
sleep 0.7
bg k4b "begin; select t.purge(); select pg_sleep(3); commit;"
sleep 1
s=$(date +%s%N); r=$(q "set lock_timeout = '500ms'; select 'libre' from public.games where id = $W for update nowait;" 2>&1 || true); t=$(ms "$s")
check "K4a. con la limpieza todavía abierta, la partida saltada ya está libre" "$r" "libre"
r=$(q "set lock_timeout = '500ms'; set role service_role; insert into public.game_messages (game_id, version, seq, character_id, trigger, text) values ($W, 1, 0, 'ai-blue', 'ambient', 'Hola') returning 'insertado';" 2>&1 || true)
check "K4b. y admite inserciones hijas (FK) sin esperar" "$r" "insertado"
wait
check "K4c. la limpieza la contó como saltada" "$(head -1 "$TMP/k4b")" "0/0/1"
q "delete from public.game_messages where game_id = $W;" >/dev/null
check "K4d. liberado el chat, se borra (y no interfiere con las pruebas siguientes)" "$(q "select t.purge();")" "1/0/0"

# K5. Reserva de turno en curso (UPDATE de games sin confirmar) y después vigente: se salta; al liberarla, se borra.
V="'aaaaaaaa-0000-4000-8000-000000000005'"
q "select t.mk($V, 'playing', interval '30 hours');" >/dev/null
bg k5 "begin; set local role service_role; update public.games set lock_token = 'dddddddd-0000-4000-8000-000000000005' where id = $V; select pg_sleep(2); commit;"
sleep 1; s=$(date +%s%N); r=$(q "select t.purge();"); t=$(ms "$s")
check "K5a. reserva de turno en curso (fila bloqueada): se salta" "$r" "0/0/1"; fast "K5b. sin esperar a la reserva" "$t"
wait
# Con la reserva ya confirmada y vigente ni siquiera es candidata: no se borra (ni cuenta como saltada).
check "K5c. reserva de turno vigente ya confirmada: no se borra" "$(q "select t.purge();")/$(q "select t.rows($V);")" "0/0/0/1/0/0/0"
q "set role service_role; update public.games set lock_token = null where id = $V;" >/dev/null
check "K5d. liberada la reserva: se borra" "$(q "select t.purge();")" "0/1/0"

# K6. Dos limpiezas a la vez: la segunda no hace nada (aunque haya candidatas) y no espera.
U="'aaaaaaaa-0000-4000-8000-000000000006'"
bg k6 "begin; select t.purge(); select pg_sleep(2); commit;"
sleep 0.7
q "select t.mk($U, 'finished', interval '2 hours');" >/dev/null
s=$(date +%s%N); r=$(q "select t.purge();"); t=$(ms "$s")
check "K6a. la segunda limpieza simultánea no borra nada" "$r" "0/0/0"; fast "K6b. y no espera a la primera" "$t"
wait
check "K6c. la candidata sigue ahí para la siguiente ejecución" "$(q "select t.purge();")" "1/0/0"

# K7. Carga: 20 partidas antiguas con chat; una sesión hace chat_claim + chat_commit (con mensaje) en todas a la vez
#     que otra lanza 40 limpiezas. Sin interbloqueos ni errores inesperados; cada partida queda entera o borrada
#     del todo, y sin huérfanos.
q "select t.mk(('bbbbbbbb-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, 'finished', interval '2 hours') from generate_series(1, 20) n;" >/dev/null
q "insert into public.game_chat_queue (game_id, version, events, state) select ('bbbbbbbb-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid, v, '[]', '{\"status\":\"playing\"}' from generate_series(1, 20) n, generate_series(2, 4) v;" >/dev/null
cat >"$TMP/k7chat.sql" <<SQL
\set ON_ERROR_STOP 0
set role service_role;
$(for n in $(seq -w 1 20); do echo "select count(*) from public.chat_claim('bbbbbbbb-0000-4000-8000-0000000000$n', 'eeeeeeee-0000-4000-8000-0000000000$n', 10, 25);"; echo "select inserted from public.chat_commit('bbbbbbbb-0000-4000-8000-0000000000$n', 'eeeeeeee-0000-4000-8000-0000000000$n', 4, '{}', '$MSG', 60);"; done)
SQL
docker exec -i "$NAME" psql -U postgres -qAt -f - <"$TMP/k7chat.sql" >"$TMP/k7chat" 2>&1 &
for _ in $(seq 1 40); do q "select t.purge();" >>"$TMP/k7purge" 2>&1 || true; done
wait
if cat "$TMP/k7chat" "$TMP/k7purge" | grep -qi "deadlock"; then echo "FALLA: K7a. interbloqueo"; fail=1; else echo "OK: K7a. ningún interbloqueo en 20 chat_claim/chat_commit y 40 limpiezas simultáneas"; fi
unexpected=$(grep -E "ERROR" "$TMP/k7chat" "$TMP/k7purge" | grep -v "violates foreign key constraint" || true)
if [ -z "$unexpected" ]; then echo "OK: K7b. sin errores inesperados (solo, si acaso, FK de partidas ya borradas)"; else echo "FALLA: K7b. $unexpected"; fail=1; fi
partial=$(q "select count(*) from generate_series(1, 20) n, lateral (select t.rows(('bbbbbbbb-0000-4000-8000-0000000000' || lpad(n::text, 2, '0'))::uuid) r) x where x.r like '0/%' and x.r <> '0/0/0/0';")
check "K7c. ninguna partida a medias (borrada pero con restos)" "$partial" "0"
check "K7d. al final, todas borradas (sin reservas pendientes)" "$(q "select t.purge();" >/dev/null; q "select count(*) from public.games where id::text like 'bbbbbbbb-%';")" "0"
orphans=$(q "select (select count(*) from public.game_messages m where not exists (select 1 from public.games g where g.id = m.game_id)) + (select count(*) from public.game_chat c where not exists (select 1 from public.games g where g.id = c.game_id)) + (select count(*) from public.game_chat_queue q where not exists (select 1 from public.games g where g.id = q.game_id));")
check "K7e. sin huérfanos" "$orphans" "0"

# K8–K10. Operaciones reales del chat que bloquean SOLO `game_chat` (su fila ya existe: chat_claim no la inserta y no
#     toma FOR KEY SHARE en `games`; chat_commit sin mensajes no inserta en `game_messages`). Aquí la limpieza llega
#     a bloquear `games` y es el SKIP LOCKED de `game_chat` el que la hace saltar (el caso del interbloqueo con un
#     bloqueo que esperara). Se comprueba: salta sin esperar, la operación termina bien, ningún interbloqueo y, una
#     vez liberada la reserva, la partida se borra con su chat.
chat_game() {  # partida terminada hace 2 h con su fila de `game_chat` ya creada y tres versiones en la cola
  q "select t.mk('$1', 'finished', interval '2 hours'); insert into public.game_chat (game_id) values ('$1');" >/dev/null
  queue "$1"
}

# K8. chat_claim con la fila de game_chat ya existente.
G8=aaaaaaaa-0000-4000-8000-000000000008
chat_game "$G8"
bg k8 "begin; set local role service_role; select count(*) from public.chat_claim('$G8', 'cccccccc-0000-4000-8000-000000000008', 10, 25); select pg_sleep(2); commit;"
sleep 0.7
# Con chat_claim en curso, la fila de la partida está libre (solo está bloqueada `game_chat`): es el caso que resuelve
# el SKIP LOCKED de `game_chat`, no el de `games`.
check "K8c. chat_claim solo bloquea game_chat (la partida admite FOR UPDATE NOWAIT)" "$(q "select 'libre' from public.games where id = '$G8' for update nowait;" 2>&1)" "libre"
s=$(date +%s%N); r=$(q "select t.purge();"); t=$(ms "$s")
check "K8a. chat_claim (fila existente) en curso: se salta" "$r" "0/0/1"; fast "K8b. sin esperar a chat_claim" "$t"
wait
check "K8d. chat_claim terminó bien (lote de 3 versiones)" "$(head -1 "$TMP/k8")" "3"
check "K8e. con su reserva vigente ya confirmada: se salta" "$(q "select t.purge();")" "0/0/1"
q "set role service_role; select public.chat_release('$G8', 'cccccccc-0000-4000-8000-000000000008');" >/dev/null
check "K8f. liberada la reserva: se borra con su chat" "$(q "select t.purge();")/$(q "select t.rows('$G8');")" "1/0/0/0/0/0/0"

# K9. chat_commit sin mensajes (fila existente, lote reservado): confirma el lote sin insertar nada.
G9=aaaaaaaa-0000-4000-8000-000000000009
chat_game "$G9"
q "set role service_role; select count(*) from public.chat_claim('$G9', 'cccccccc-0000-4000-8000-000000000009', 10, 25);" >/dev/null
bg k9 "begin; set local role service_role; select inserted, has_more from public.chat_commit('$G9', 'cccccccc-0000-4000-8000-000000000009', 4, '{}', '[]', 60); select pg_sleep(2); commit;"
sleep 0.7
check "K9e. chat_commit sin mensajes solo bloquea game_chat (la partida admite FOR UPDATE NOWAIT)" "$(q "select 'libre' from public.games where id = '$G9' for update nowait;" 2>&1)" "libre"
s=$(date +%s%N); r=$(q "select t.purge();"); t=$(ms "$s")
check "K9a. chat_commit sin mensajes en curso: se salta" "$r" "0/0/1"; fast "K9b. sin esperar a chat_commit" "$t"
wait
check "K9c. chat_commit terminó bien (0 mensajes, cola vacía)" "$(head -1 "$TMP/k9")" "0|f"
check "K9d. confirmado (reserva liberada): se borra con su chat" "$(q "select t.purge();")/$(q "select t.rows('$G9');")" "1/0/0/0/0/0/0"

# K10. chat_release durante la limpieza.
G10=aaaaaaaa-0000-4000-8000-000000000010
chat_game "$G10"
q "set role service_role; select count(*) from public.chat_claim('$G10', 'cccccccc-0000-4000-8000-000000000010', 10, 25);" >/dev/null
bg k10 "begin; set local role service_role; select public.chat_release('$G10', 'cccccccc-0000-4000-8000-000000000010'); select 'liberada'; select pg_sleep(2); commit;"
sleep 0.7
check "K10e. chat_release solo bloquea game_chat (la partida admite FOR UPDATE NOWAIT)" "$(q "select 'libre' from public.games where id = '$G10' for update nowait;" 2>&1)" "libre"
s=$(date +%s%N); r=$(q "select t.purge();"); t=$(ms "$s")
check "K10a. chat_release en curso: se salta" "$r" "0/0/1"; fast "K10b. sin esperar a chat_release" "$t"
wait
check "K10c. chat_release terminó bien" "$(grep -c '^liberada$' "$TMP/k10")" "1"
check "K10d. liberada: se borra con su chat" "$(q "select t.purge();")/$(q "select t.rows('$G10');")" "1/0/0/0/0/0/0"

if cat "$TMP"/k8 "$TMP"/k9 "$TMP"/k10 | grep -qiE "deadlock|ERROR"; then echo "FALLA: K8–K10. errores o interbloqueos: $(cat "$TMP"/k8 "$TMP"/k9 "$TMP"/k10 | grep -iE 'deadlock|ERROR')"; fail=1
else echo "OK: K8–K10. ningún error ni interbloqueo en chat_claim, chat_commit y chat_release"; fi
if docker logs "$NAME" 2>&1 | grep -qi "deadlock detected"; then echo "FALLA: interbloqueo en el registro de PostgreSQL"; fail=1
else echo "OK: ningún «deadlock detected» en el registro de PostgreSQL durante todas las pruebas"; fi

[ "$fail" -eq 0 ] && echo "TODAS LAS PRUEBAS DE LIMPIEZA PASAN" || exit 1
