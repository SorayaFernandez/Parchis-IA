// Avance de una partida: aplica UNA acción (tirar o mover) del jugador en turno.
// Protocolo común (`runTurn`; ver SQL de `public.games` y su trigger `games_guard`):
//   1. Leer la partida y comprobar la versión esperada y que sigue en juego.
//   2. Reservar el turno (lock_token; plazo de 20 s fijado por PostgreSQL).
//   3. Decidir la acción y aplicarla con el motor sobre el estado reservado.
//   4. Confirmar como versión + 1 con el mismo token (libera la reserva).
//   Si algo falla tras reservar, se libera la reserva.
// `advanceGame` decide con la IA (dado del servidor + estrategia del personaje). En el turno del humano solo juega
// por él si ha vencido el plazo de la fase (60 s, comparado con la hora de PostgreSQL; ver `turnTimer.ts`): tira
// el dado o mueve con la estrategia local, nunca con el LLM. Si no ha vencido, `awaiting_human` con el plazo.
// Las acciones del humano usan el mismo protocolo (`humanAction.ts`).
// Un reintento o una petición duplicada con la misma `expectedVersion` nunca repite un movimiento:
// la versión ya habrá cambiado (version_conflict) o la reserva estará tomada (turn_in_progress).

import { applyAction, type EngineError, type GameAction, type GameEvent, type GameState } from "@/lib/engine";
import { decideAction, type RandomSource } from "./ai";
import { decideActionWithSelector, type MoveFallbackReason } from "./moveSelector/decide";
import type { MoveSelector } from "./moveSelector/gateway";
import type { MoveQuota } from "./moveSelector/quota";
import type { GamesRepository } from "./repository";
import { isHumanTurn } from "./match";
import type { StoredGame } from "./schemas";
import { HUMAN_TURN_LIMIT_MS, pgTimestampCeilMs, type TurnTimer } from "./turnTimer";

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
  /**
   * Avance de la IA: le toca al jugador humano y su plazo no ha vencido (o no se puede saber: falla cerrado).
   * No se ha guardado nada. `timer`: el plazo según PostgreSQL, si se conoce.
   */
  | { kind: "awaiting_human"; version: number; timer?: TurnTimer }
  /** Acción humana: no es el turno del humano (o la partida no tiene humano). No se ha reservado nada. */
  | { kind: "not_your_turn"; version: number }
  /** Acción humana: el motor la rechaza (código del motor). No se ha guardado nada. */
  | { kind: "illegal_action"; version: number; reason: EngineError }
  /**
   * Acción humana que llega con el plazo de la fase ya vencido (hora de PostgreSQL, con la reserva tomada): se
   * rechaza y, en su lugar, el servidor ha confirmado la acción automática de la estrategia local (`game`).
   */
  | { kind: "turn_expired"; game: StoredGame; action: GameAction; events: GameEvent[] };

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
  /**
   * Aviso si no se puede leer el plazo del turno humano (`game_turn_clock` sin aplicar, BD caída…). Entonces
   * nunca se juega por el humano (`awaiting_human` sin plazo). Solo para el registro.
   */
  onTurnClockError?: (error: unknown) => void;
}

/** Error del motor al aplicar la acción elegida (no debería ocurrir: la IA solo elige jugadas legales). */
export class EngineRejectedActionError extends Error {
  override name = "EngineRejectedActionError";
}

export async function advanceGame(id: string, expectedVersion: number, deps: AdvanceDeps): Promise<AdvanceResult> {
  const { repository, rollDie, newToken, random, moveSelector, moveQuota, signal, onMoveFallback, onMoveTrace, onTurnClockError } = deps;
  /** Versión reservada cuyo plazo humano ha vencido según PostgreSQL (solo entonces se juega por el humano). */
  let expiredHumanVersion: number | null = null;

  return runTurn(id, expectedVersion, {
    repository,
    newToken,
    // Turno del humano: solo se juega por él si su plazo ha vencido. Se comprueba antes de reservar (para no
    // reservar en vano y responder con el plazo) y otra vez con la reserva tomada, con la hora de PostgreSQL.
    check: async (game, stage) => {
      if (!isHumanTurn(game.state)) return null;
      const result = await checkHumanDeadline(repository, id, game.version, onTurnClockError);
      if (stage === "claimed") expiredHumanVersion = result === null ? game.version : null;
      return result;
    },
    // Con dos o más movimientos legales y selector, se consulta al LLM (dentro de la reserva: su respuesta solo
    // puede aplicarse a esta versión) y, si falla, a la estrategia local. El motor vuelve a validar después.
    decide: async (state) => {
      if (isHumanTurn(state)) {
        // Plazo vencido: el servidor tira el dado (generador del servidor) o elige con la estrategia local.
        // Nunca el selector LLM ni su cupo. Defensa: sin el vencimiento comprobado con la reserva, no se juega.
        if (expiredHumanVersion === null) throw new Error("Turno humano sin plazo vencido");
        return { action: decideAction(state, rollDie) };
      }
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
   * Comprobación antes de reservar (`read`, con la partida leída) y, otra vez, con la reserva tomada (`claimed`,
   * con la partida reservada: misma versión, mismo estado y mismo `updatedAt`). Un resultado distinto de `null`
   * termina sin aplicar nada (y, con la reserva tomada, la libera).
   */
  check: (game: StoredGame, stage: "read" | "claimed") => AdvanceResult | null | Promise<AdvanceResult | null>;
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
  const precheck = await check(current, "read");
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
    const rejected = await check(claimed, "claimed");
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

/** Estado del plazo de la fase actual del turno humano, según PostgreSQL. */
export type HumanDeadline =
  /** Ha vencido para esta versión: el servidor juega por el humano y ya no acepta su acción. */
  | { status: "expired" }
  /** Sigue vigente. `timer`: el plazo para el cliente (si las marcas de tiempo son legibles). */
  | { status: "pending"; timer?: TurnTimer }
  /** La partida ya está en otra versión. */
  | { status: "conflict"; currentVersion: number }
  /** No se puede saber (función sin aplicar, BD caída, sin fila): nunca se juega por el humano. */
  | { status: "unavailable" };

/**
 * Plazo de la fase de la versión `version` del turno humano, con la hora de PostgreSQL (`game_turn_clock`). Nunca
 * lanza: un fallo es `unavailable` (y se avisa a `onError`, solo para el registro).
 */
export async function readHumanDeadline(
  repository: GamesRepository,
  id: string,
  version: number,
  onError?: (error: unknown) => void,
): Promise<HumanDeadline> {
  let clock;
  try {
    clock = await repository.turnClock(id, version, HUMAN_TURN_LIMIT_MS);
  } catch (error) {
    try {
      onError?.(error);
    } catch {
      // El registro nunca cambia el resultado.
    }
    return { status: "unavailable" };
  }
  if (!clock) return { status: "unavailable" };
  if (clock.version !== version) return { status: "conflict", currentVersion: clock.version };
  if (clock.expired) return { status: "expired" };
  try {
    return {
      status: "pending",
      timer: {
        deadline: new Date(pgTimestampCeilMs(clock.deadline)).toISOString(),
        serverTime: new Date(Date.parse(clock.serverTime)).toISOString(),
        limitMs: HUMAN_TURN_LIMIT_MS,
      },
    };
  } catch {
    return { status: "pending" };
  }
}

/**
 * Avance en el turno humano: `null` si su plazo ha vencido (se juega por él); si no, `awaiting_human` (con el
 * plazo si se conoce) o `version_conflict`. Sin saber que ha vencido, nunca se juega por el humano.
 */
async function checkHumanDeadline(
  repository: GamesRepository,
  id: string,
  version: number,
  onError: AdvanceDeps["onTurnClockError"],
): Promise<AdvanceResult | null> {
  const deadline = await readHumanDeadline(repository, id, version, onError);
  switch (deadline.status) {
    case "expired":
      return null;
    case "conflict":
      return { kind: "version_conflict", currentVersion: deadline.currentVersion };
    case "pending":
      return { kind: "awaiting_human", version, ...(deadline.timer ? { timer: deadline.timer } : {}) };
    case "unavailable":
      return { kind: "awaiting_human", version };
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
