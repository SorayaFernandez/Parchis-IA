// Avance de una partida: aplica UNA acción (tirar o mover) del jugador en turno.
// Protocolo común (`runTurn`; ver SQL de `public.games` y su trigger `games_guard`):
//   1. Leer la partida y comprobar la versión esperada y que sigue en juego.
//   2. Reservar el turno (lock_token; plazo de 20 s fijado por PostgreSQL).
//   3. Decidir la acción y aplicarla con el motor sobre el estado reservado.
//   4. Confirmar como versión + 1 con el mismo token (libera la reserva).
//   Si algo falla tras reservar, se libera la reserva.
// `advanceGame` decide con la IA (dado del servidor + estrategia del personaje) y nunca juega el turno del
// humano (`awaiting_human`); las acciones del humano usan el mismo protocolo (`humanAction.ts`).
// Un reintento o una petición duplicada con la misma `expectedVersion` nunca repite un movimiento:
// la versión ya habrá cambiado (version_conflict) o la reserva estará tomada (turn_in_progress).

import { applyAction, type EngineError, type GameAction, type GameEvent, type GameState } from "@/lib/engine";
import type { RandomSource } from "./ai";
import { decideActionWithSelector, type MoveFallbackReason } from "./moveSelector/decide";
import type { MoveSelector } from "./moveSelector/gateway";
import type { MoveQuota } from "./moveSelector/quota";
import type { GamesRepository } from "./repository";
import { isHumanTurn } from "./match";
import type { StoredGame } from "./schemas";

export type AdvanceResult =
  | { kind: "advanced"; game: StoredGame; action: GameAction; events: GameEvent[] }
  | { kind: "not_found" }
  | { kind: "game_finished"; version: number }
  /** La partida no está en la versión esperada (otra petición avanzó antes o es un reintento). */
  | { kind: "version_conflict"; currentVersion: number }
  /** Otra petición tiene reservado el turno ahora mismo. */
  | { kind: "turn_in_progress" }
  /** La reserva caducó antes de confirmar: no se ha guardado nada. */
  | { kind: "lease_expired" }
  /** Avance de la IA: le toca al jugador humano (nunca se juega por él). No se ha reservado nada. */
  | { kind: "awaiting_human"; version: number }
  /** Acción humana: no es el turno del humano (o la partida no tiene humano). No se ha reservado nada. */
  | { kind: "not_your_turn"; version: number }
  /** Acción humana: el motor la rechaza (código del motor). No se ha guardado nada. */
  | { kind: "illegal_action"; version: number; reason: EngineError };

export interface AdvanceDeps {
  repository: GamesRepository;
  /** Valor del dado (1–6). En el servidor: crypto.randomInt(1, 7). */
  rollDie: () => number;
  /** Token único para la reserva. En el servidor: crypto.randomUUID(). */
  newToken: () => string;
  /**
   * Azar en [0, 1) para los personajes con azar acotado (Chispa). En el servidor: crypto.
   * Sin él, todos eligen siempre su mejor jugada (determinista).
   */
  random?: RandomSource;
  /**
   * Selector estratégico con LLM (fase 8.3). Solo se consulta tras reservar y con dos o más movimientos
   * legales; su elección se valida con el motor y, si falla, se usa la estrategia local. Sin él (sin
   * configurar, fuera de Vercel o en Development), el comportamiento es exactamente el de siempre.
   */
  moveSelector?: MoveSelector;
  /**
   * Cupo de consultas al selector por partida (F4: 20, en Upstash). Sin él, el selector no se consulta
   * aunque exista (falla cerrado): se usa la estrategia local.
   */
  moveQuota?: MoveQuota;
  /** Cancelación de quien llama (la petición HTTP), que se pasa al selector. */
  signal?: AbortSignal;
  /** Aviso cuando, tras consultar al selector, se usa la estrategia local (para el registro). */
  onMoveFallback?: (reason: MoveFallbackReason) => void;
  /**
   * Trazabilidad: tras confirmar (o no) la versión, si se llegó a consultar al modelo, el origen de la jugada,
   * la duración de la consulta, el motivo si se usó la estrategia local y si se guardó. No cambia nada.
   */
  onMoveTrace?: (trace: { source: "llm" | "local"; durationMs: number; reason?: string; saved: boolean }) => void;
}

/** Error del motor al aplicar la acción elegida (no debería ocurrir: la IA solo elige jugadas legales). */
export class EngineRejectedActionError extends Error {
  override name = "EngineRejectedActionError";
}

export async function advanceGame(id: string, expectedVersion: number, deps: AdvanceDeps): Promise<AdvanceResult> {
  const { repository, rollDie, newToken, random, moveSelector, moveQuota, signal, onMoveFallback, onMoveTrace } = deps;

  return runTurn(id, expectedVersion, {
    repository,
    newToken,
    // Nunca se juega por el humano: si le toca a él, no se reserva (y, por si acaso, tampoco con el estado reservado).
    check: (state, version) => (isHumanTurn(state) ? { kind: "awaiting_human", version } : null),
    // Con dos o más movimientos legales y selector, se consulta al LLM (dentro de la reserva: su respuesta solo
    // puede aplicarse a esta versión) y, si falla, a la estrategia local. El motor vuelve a validar después.
    decide: async (state) => {
      const decided = await decideActionWithSelector(state, {
        rollDie,
        random,
        selector: moveSelector,
        signal,
        onFallback: onMoveFallback,
        consumeQuota: moveQuota ? () => moveQuota.tryConsume(id) : undefined,
      });
      return {
        action: decided.action,
        afterCommit: decided.consulted
          ? (saved) => traceQuietly(onMoveTrace, { source: decided.source, ...decided.consulted!, saved })
          : undefined,
      };
    },
  });
}

/** Decisión de un turno: la acción y, opcionalmente, qué hacer al saber si se guardó (trazas). */
export interface TurnDecision {
  action: GameAction;
  afterCommit?: (saved: boolean) => void;
}

export interface TurnDeps {
  repository: GamesRepository;
  newToken: () => string;
  /**
   * Comprobación del estado antes de reservar y, otra vez, sobre el estado reservado (defensa: con la misma
   * versión es el mismo estado). Un resultado distinto de `null` termina sin aplicar nada.
   */
  check: (state: GameState, version: number) => AdvanceResult | null;
  /** Elige la acción sobre el estado reservado (solo se llama con la reserva tomada). */
  decide: (state: GameState) => Promise<TurnDecision>;
}

/**
 * Protocolo común de un turno (IA o humano):
 *   1. Leer la partida y comprobar la versión esperada, que sigue en juego y `check`.
 *   2. Reservar el turno (lock_token; plazo de 20 s fijado por PostgreSQL).
 *   3. `check` sobre el estado reservado, decidir y aplicar con el motor.
 *   4. Confirmar como versión + 1 con el mismo token (libera la reserva).
 *   Si algo falla o se rechaza tras reservar, se libera la reserva.
 */
export async function runTurn(id: string, expectedVersion: number, deps: TurnDeps): Promise<AdvanceResult> {
  const { repository, newToken, check, decide } = deps;

  // 1. Comprobaciones previas (evitan reservar en vano y dan respuestas precisas).
  const current = await repository.get(id);
  if (!current) return { kind: "not_found" };
  if (current.version !== expectedVersion) return { kind: "version_conflict", currentVersion: current.version };
  if (current.status === "finished") return { kind: "game_finished", version: current.version };
  const precheck = check(current.state, current.version);
  if (precheck) return precheck;

  // 2. Reservar. Si falla, se averigua el motivo con una lectura nueva.
  const token = newToken();
  const claimed = await repository.claim(id, expectedVersion, token);
  if (!claimed) {
    const now = await repository.get(id);
    if (!now) return { kind: "not_found" };
    if (now.version !== expectedVersion) return { kind: "version_conflict", currentVersion: now.version };
    if (now.status === "finished") return { kind: "game_finished", version: now.version };
    return { kind: "turn_in_progress" };
  }

  try {
    // 3. Todo se decide y se aplica sobre el estado reservado (el de la BD en esa versión).
    const rejected = check(claimed.state, claimed.version);
    if (rejected) {
      await releaseQuietly(repository, id, token);
      return rejected;
    }
    const { action, afterCommit } = await decide(claimed.state);
    const result = applyAction(claimed.state, action);
    if (!result.ok) throw new EngineRejectedActionError(`El motor rechazó ${action.type}: ${result.error}`);

    // 4. Confirmar como versión + 1. Si la reserva caducó, la BD lo rechaza y no se guarda nada.
    const saved = await repository.commit(id, expectedVersion, token, {
      state: result.state,
      action,
      events: result.events,
    });
    afterCommit?.(saved !== null);
    if (!saved) {
      await releaseQuietly(repository, id, token);
      return { kind: "lease_expired" };
    }
    return { kind: "advanced", game: saved, action, events: result.events };
  } catch (error) {
    await releaseQuietly(repository, id, token);
    throw error;
  }
}

/** La trazabilidad nunca cambia el resultado del avance. */
function traceQuietly(onMoveTrace: AdvanceDeps["onMoveTrace"], trace: Parameters<NonNullable<AdvanceDeps["onMoveTrace"]>>[0]): void {
  try {
    onMoveTrace?.(trace);
  } catch {
    // Sin efecto en la partida.
  }
}

/** Libera la reserva sin ocultar el error original si la liberación también falla (caducará sola). */
async function releaseQuietly(repository: GamesRepository, id: string, token: string): Promise<void> {
  try {
    await repository.release(id, token);
  } catch {
    // La reserva caduca sola a los 20 s.
  }
}
