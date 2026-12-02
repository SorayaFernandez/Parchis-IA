// Acción del jugador humano (tirar o mover), con el mismo protocolo de reserva y versiones que el avance de la
// IA (`runTurn` en advance.ts). Lo que pide el cliente es solo la INTENCIÓN: el jugador es siempre `human`
// (lo acredita el asiento en la ruta, nunca el cliente) y el dado lo genera el servidor.
//
// - Antes de reservar: la partida debe tener humano y ser su turno (`not_your_turn`). Si el plazo de la fase aún
//   no ha vencido (o no se puede saber), el motor debe aceptar la acción sobre el estado leído (`illegal_action`
//   con su código). Una acción rechazada nunca reserva ni tira.
// - Con la reserva: se vuelve a leer el plazo con la hora de PostgreSQL (`game_turn_clock`) y ESO decide:
//     · vigente → se repite la comprobación de la acción y, solo entonces, se tira el dado y se aplica;
//     · vencido → la acción manual se rechaza y el servidor confirma en su lugar la acción automática
//       (`decideAction`: dado del servidor o estrategia local; nunca el LLM). Resultado `turn_expired`.
//   Así, una petición manual tardía nunca se confirma, aunque llegue antes que la de `/advance`.
// - Sin poder leer el plazo (función SQL sin aplicar, BD caída), la acción manual se procesa como antes: sin
//   plazo conocido nadie juega por el humano, y bloquearle impediría jugar.
// - Dos acciones con la misma versión (doble clic, dos pestañas) o una acción a la vez que un avance (de la IA o
//   automático): solo una puede reservar y confirmar; la otra recibe 409 sin cambiar nada.

import { applyAction, type GameAction, type GameState } from "@/lib/engine";
import { decideAction } from "./ai";
import { readHumanDeadline, runTurn, type AdvanceResult } from "./advance";
import { HUMAN_ID, getHumanPlayer, isHumanTurn } from "./match";
import type { GamesRepository } from "./repository";

/** Lo que puede pedir el cliente: sin jugador ni valor del dado. */
export type HumanIntent = { type: "roll" } | { type: "move"; pieceIndex: number };

export interface HumanActionDeps {
  repository: GamesRepository;
  /** Valor del dado (1–6). En el servidor: crypto.randomInt(1, 7). Solo se llama con la reserva tomada. */
  rollDie: () => number;
  /** Token único para la reserva. En el servidor: crypto.randomUUID(). */
  newToken: () => string;
  /** Aviso si no se puede leer el plazo (solo para el registro). */
  onTurnClockError?: (error: unknown) => void;
}

/** Acción del motor para la intención; `value` solo se usa en las tiradas. */
function toAction(intent: HumanIntent, value: number): GameAction {
  return intent.type === "roll"
    ? { type: "roll", playerId: HUMAN_ID, value }
    : { type: "move", playerId: HUMAN_ID, pieceIndex: intent.pieceIndex };
}

/**
 * ¿Acepta el motor esto ahora? `null` si sí. Para una tirada, el valor no cambia si es aceptable (turno, sin dado
 * ni bonus pendiente), así que se prueba con un valor cualquiera.
 */
function checkIntent(intent: HumanIntent, state: GameState, version: number): AdvanceResult | null {
  const probe = applyAction(state, toAction(intent, 1));
  return probe.ok ? null : { kind: "illegal_action", version, reason: probe.error };
}

export async function humanAct(id: string, expectedVersion: number, intent: HumanIntent, deps: HumanActionDeps): Promise<AdvanceResult> {
  const { repository, rollDie, newToken, onTurnClockError } = deps;
  /** Plazo vencido para la versión reservada: se juega la acción automática en lugar de la manual. */
  let automatic = false;

  const result = await runTurn(id, expectedVersion, {
    repository,
    newToken,
    check: async (game, stage) => {
      if (!getHumanPlayer(game.state) || !isHumanTurn(game.state)) return { kind: "not_your_turn", version: game.version };
      const deadline = await readHumanDeadline(repository, id, game.version, onTurnClockError);
      if (deadline.status === "conflict") return { kind: "version_conflict", currentVersion: deadline.currentVersion };
      const expired = deadline.status === "expired";
      // Con la reserva tomada decide la hora de PostgreSQL de ese momento (antes de reservar, solo orienta).
      if (stage === "claimed") automatic = expired;
      return expired ? null : checkIntent(intent, game.state, game.version);
    },
    // El dado se tira aquí, con la reserva tomada y la acción (o el vencimiento) ya comprobados.
    decide: async (state) =>
      automatic
        ? { action: decideAction(state, rollDie) }
        : { action: toAction(intent, intent.type === "roll" ? rollDie() : 0) },
  });

  if (automatic && result.kind === "advanced") return { kind: "turn_expired", game: result.game, action: result.action, events: result.events };
  return result;
}
