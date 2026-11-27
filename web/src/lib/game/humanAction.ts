// Acción del jugador humano (tirar o mover), con el mismo protocolo de reserva y versiones que el avance de la
// IA (`runTurn` en advance.ts). Lo que pide el cliente es solo la INTENCIÓN: el jugador es siempre `human`
// (lo acredita el asiento en la ruta, nunca el cliente) y el dado lo genera el servidor.
//
// - Antes de reservar: la partida debe tener humano y ser su turno (`not_your_turn`), y el motor debe aceptar
//   la acción sobre el estado leído (`illegal_action` con su código). Una acción rechazada nunca reserva ni tira.
// - Con la reserva: se repite la comprobación sobre el estado reservado (misma versión) y, solo entonces, se
//   tira el dado y se aplica con `applyAction`, que vuelve a validar. Después, confirmar versión + 1.
// - Dos acciones con la misma versión (doble clic, dos pestañas) o una acción a la vez que un avance de la
//   IA: solo una puede reservar y confirmar; la otra recibe 409 sin cambiar nada.

import { applyAction, type GameAction, type GameState } from "@/lib/engine";
import { runTurn, type AdvanceResult } from "./advance";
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
}

/** Acción del motor para la intención; `value` solo se usa en las tiradas. */
function toAction(intent: HumanIntent, value: number): GameAction {
  return intent.type === "roll"
    ? { type: "roll", playerId: HUMAN_ID, value }
    : { type: "move", playerId: HUMAN_ID, pieceIndex: intent.pieceIndex };
}

/**
 * ¿Puede el humano hacer esto ahora? `null` si sí. La legalidad la decide el motor: para una tirada, el valor no
 * cambia si es aceptable (turno, sin dado ni bonus pendiente), así que se prueba con un valor cualquiera.
 */
function checkIntent(intent: HumanIntent, state: GameState, version: number): AdvanceResult | null {
  if (!getHumanPlayer(state) || !isHumanTurn(state)) return { kind: "not_your_turn", version };
  const probe = applyAction(state, toAction(intent, 1));
  return probe.ok ? null : { kind: "illegal_action", version, reason: probe.error };
}

export async function humanAct(id: string, expectedVersion: number, intent: HumanIntent, deps: HumanActionDeps): Promise<AdvanceResult> {
  const { repository, rollDie, newToken } = deps;
  return runTurn(id, expectedVersion, {
    repository,
    newToken,
    check: (state, version) => checkIntent(intent, state, version),
    // El dado se tira aquí, con la reserva tomada y la acción ya validada sobre el estado reservado.
    decide: async () => ({ action: toAction(intent, intent.type === "roll" ? rollDie() : 0) }),
  });
}
