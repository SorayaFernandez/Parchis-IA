// Registro de los fallos al leer el plazo del turno humano (`game_turn_clock`): solo el tipo y el código, como
// mucho una vez por minuto por código. Sin la función (SQL sin aplicar) nunca se juega por el humano.

import { GameRepositoryError } from "./repository";

const INTERVAL_MS = 60_000;
const lastLogged = new Map<string, number>();

export function logTurnClockError(error: unknown, now = Date.now()): void {
  const code = error instanceof GameRepositoryError ? `${error.kind}${error.code ? ` ${error.code}` : ""}` : "desconocido";
  const last = lastLogged.get(code);
  if (last !== undefined && now - last < INTERVAL_MS) return;
  lastLogged.set(code, now);
  console.error(`[turn-timer] no se puede leer el plazo del turno humano (${code}); no se juega por el humano`);
}
