#!/usr/bin/env bash
# Pruebas de `game_turn_clock` (9.0-turn-clock.sql) sobre un PostgreSQL 17 DESECHABLE en Docker.
# NO se conecta a Supabase. Uso (desde web/): bash supabase/tests/run-turn-clock-sql-tests.sh
# Aplica supabase-stub.sql, 6.1-games.sql y 9.0-turn-clock.sql (dos veces: idempotencia), ejecuta
# 9.0-turn-clock.test.sql y borra el contenedor al terminar.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
NAME="parchis-turn-clock-sql-test-$$"
IMAGE="postgres:17-alpine"
OUT="$(mktemp)"
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true; rm -f "$OUT"' EXIT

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
apply "$DIR/../9.0-turn-clock.sql"   # 1.ª aplicación
apply "$DIR/../9.0-turn-clock.sql"   # 2.ª aplicación: idempotencia
echo "9.0-turn-clock.sql aplicado dos veces sin errores"

psql_file "$DIR/9.0-turn-clock.test.sql" >"$OUT" 2>&1 || { cat "$OUT"; echo "FALLAN LAS PRUEBAS SQL"; exit 1; }
grep -E "OK: |COMPLETADAS" "$OUT" | sed -E 's/^.*NOTICE: +//'
ok=$(grep -c "OK: " "$OUT" || true)
echo "$ok comprobaciones superadas"
