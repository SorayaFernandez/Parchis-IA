// Vista del jugador humano en /partida/[id] (puro: sin React, red ni cookies).
// Decide qué puede hacer quien mira (jugar o solo mirar), qué toca en cada momento y qué mensajes ver. Las
// reglas son del motor: las fichas seleccionables son exactamente `humanMovablePieces` (= getAvailableMoves).

import { applyAction, type EngineError, type GameState, type PlayerId } from "@/lib/engine";
import type { HumanActionError } from "./live";
import { HUMAN_ID, canHumanRoll, getHumanPlayer, humanMovablePieces, isHumanTurn } from "./match";

/** Quien abre la partida: con el asiento de ESTA partida juega; sin él, solo mira. */
export type PlayerRole = "player" | "spectator";

/**
 * Rol de quien mira una partida: solo juega en una partida con humano, con el asiento confirmado por el servidor
 * (`seat`: `true` sí, `false` no, `null` aún sin comprobar) y sin haberlo perdido (`no_seat` en una jugada).
 */
export function resolveRole({ humanMatch, seat, seatLost }: { humanMatch: boolean; seat: boolean | null; seatLost: boolean }): PlayerRole {
  return humanMatch && !seatLost && seat === true ? "player" : "spectator";
}

/** Lo que el controlador sabe ahora mismo (de `LiveView`). */
export interface PlayerContext {
  role: PlayerRole;
  /** Todo lo recibido está mostrado y le toca al humano (`LiveView.awaitingHuman`). */
  awaitingHuman: boolean;
  /** Hay una acción humana enviada sin respuesta (`LiveView.acting`). */
  acting: boolean;
  /** Animación de fichas en curso. */
  animating: boolean;
  /** Se acabó el plazo de la fase (60 s): el servidor juega por el humano; sus controles quedan desactivados. */
  timeUp?: boolean;
}

export type PlayerStatus =
  | { kind: "spectator" }
  | { kind: "your_roll" }
  /**
   * `auto`: ficha que se mueve sola cuando hay varias jugadas y todas son equivalentes; `null` si hay que elegirla en el
   * tablero (también con una sola jugada legal: el jugador la pulsa).
   */
  | { kind: "your_move"; pieces: number[]; auto: number | null }
  | { kind: "your_bonus"; amount: number; pieces: number[]; auto: number | null }
  | { kind: "acting" }
  | { kind: "animating" }
  /** Se acabó su tiempo: el sistema está jugando por él (sin controles hasta la versión siguiente). */
  | { kind: "time_up" }
  | { kind: "other_turn"; playerId: PlayerId }
  /** El humano ya ha llevado sus cuatro fichas a la meta; los demás siguen por los otros puestos. */
  | { kind: "you_finished"; place: number }
  | { kind: "finished"; won: boolean };

/** Estado del jugador en este momento (para el texto de la interfaz y para habilitar los controles). */
export function playerStatus(state: GameState, ctx: PlayerContext): PlayerStatus {
  if (state.status === "finished") return { kind: "finished", won: state.winner === HUMAN_ID };
  if (ctx.role === "spectator") return { kind: "spectator" };
  if (ctx.acting) return { kind: "acting" };
  if (ctx.animating) return { kind: "animating" };
  const place = state.ranking.indexOf(HUMAN_ID);
  if (place >= 0) return { kind: "you_finished", place: place + 1 };
  if (!isHumanTurn(state)) return { kind: "other_turn", playerId: state.turn };
  if (ctx.timeUp) return { kind: "time_up" };
  // Su turno, pero aún llegan versiones o se espera una: de momento, como si se moviera una ficha.
  if (!ctx.awaitingHuman) return { kind: "animating" };
  if (canHumanRoll(state)) return { kind: "your_roll" };
  const pieces = humanMovablePieces(state);
  // Con una sola jugada legal no se mueve sola: el jugador la pulsa en el tablero. Solo varias equivalentes.
  const auto = equivalentMovePiece(state, pieces);
  if (state.pendingBonus) return { kind: "your_bonus", amount: state.pendingBonus.amount, pieces, auto };
  return { kind: "your_move", pieces, auto };
}

/**
 * Estado sin la identidad de las fichas de cada jugador: para cada uno, sus fichas ordenadas por posición (y
 * orden de llegada, que decide capturas futuras), y la última ficha movida por su posición en lugar de su índice.
 * El orden de llegada de las fichas en casa no cuenta: el motor lo vuelve a asignar al sacarlas.
 */
function withoutPieceIdentity(state: GameState): string {
  const pieceKey = (p: GameState["players"][number]["pieces"][number]) =>
    JSON.stringify([p.state, p.steps, p.state === "base" ? 0 : p.arrivalOrder]);
  const last = state.lastMovedPiece;
  const lastPiece = last ? state.players.find((p) => p.id === last.playerId)?.pieces[last.pieceIndex] : undefined;
  return JSON.stringify({
    ...state,
    players: state.players.map((p) => ({ ...p, pieces: p.pieces.map(pieceKey).sort() })),
    lastMovedPiece: last && lastPiece ? { playerId: last.playerId, piece: pieceKey(lastPiece) } : last,
  });
}

/**
 * Si todas las jugadas legales `pieces` (las del motor) dejan la partida igual salvo por cuál de sus fichas se ha
 * movido —p. ej., sacar de casa con un 5 cualquiera de varias fichas que están en casa—, la de índice más bajo; si
 * alguna tiene consecuencias distintas, `null` (hay que elegir). Cada jugada se simula con `applyAction`: no se
 * duplica ninguna regla.
 */
export function equivalentMovePiece(state: GameState, pieces: readonly number[]): number | null {
  if (pieces.length < 2) return null;
  let reference: string | null = null;
  for (const pieceIndex of pieces) {
    const result = applyAction(state, { type: "move", playerId: state.turn, pieceIndex });
    if (!result.ok) return null;
    const key = withoutPieceIdentity(result.state);
    if (reference === null) reference = key;
    else if (key !== reference) return null;
  }
  return Math.min(...pieces);
}

/** Texto del estado, en español de España y en segunda persona para el humano. */
export function playerStatusText(status: PlayerStatus, names: Readonly<Record<PlayerId, string>>): string {
  switch (status.kind) {
    case "spectator":
      return "Estás viendo la partida";
    case "your_roll":
      return "Tu turno: lanza el dado";
    case "your_move":
      if (status.pieces.length === 1) return "Solo puedes mover una ficha: púlsala en el tablero";
      return status.auto !== null ? "Todas tus jugadas son iguales: se mueve sola" : "Elige qué ficha mueves";
    case "your_bonus":
      if (status.pieces.length === 1) return `Bonus de +${status.amount}: solo puedes mover una ficha, púlsala en el tablero`;
      return status.auto !== null
        ? `Bonus de +${status.amount}: todas tus jugadas son iguales, se mueve sola`
        : `Bonus de +${status.amount}: elige qué ficha mueves`;
    case "acting":
      return "Enviando tu jugada…";
    case "animating":
      return "Moviendo ficha…";
    case "time_up":
      return "Se acabó el tiempo: el sistema juega por ti…";
    case "other_turn":
      return `Turno de ${names[status.playerId] ?? status.playerId}`;
    case "you_finished":
      return `Has terminado en ${status.place}º lugar: los demás siguen jugando`;
    case "finished":
      return status.won ? "¡Has ganado la partida!" : "La partida ha terminado";
  }
}

/** Puede lanzar el dado ahora (el valor lo genera el servidor). */
export function canPlayerRoll(state: GameState, ctx: PlayerContext): boolean {
  return playerStatus(state, ctx).kind === "your_roll";
}

/** Fichas propias que puede elegir ahora (las del motor); vacío si no puede mover. */
export function selectablePieces(state: GameState, ctx: PlayerContext): number[] {
  const status = playerStatus(state, ctx);
  return status.kind === "your_move" || status.kind === "your_bonus" ? status.pieces : [];
}

/**
 * Ficha que se mueve sola: solo si hay varias jugadas legales y todas son equivalentes (`equivalentMovePiece`). Con
 * una única jugada legal, el jugador la pulsa en el tablero. `null` si hay que elegir o no se puede mover.
 */
export function autoMovePiece(state: GameState, ctx: PlayerContext): number | null {
  const status = playerStatus(state, ctx);
  return status.kind === "your_move" || status.kind === "your_bonus" ? status.auto : null;
}

/** Color del humano en la partida (para los textos y la interfaz), o `null` si no hay humano. */
export const humanColorOf = (state: GameState) => getHumanPlayer(state)?.color ?? null;

/** Motivo del motor → frase comprensible (nunca el código). */
const REASONS: Partial<Record<EngineError, string>> = {
  ROLL_FIRST: "Primero tienes que lanzar el dado.",
  DICE_ALREADY_ROLLED: "Ya has lanzado el dado: ahora mueve una ficha.",
  BONUS_PENDING: "Antes tienes que mover una ficha con el bonus.",
  MUST_EXIT_HOME: "Con un 5 tienes que sacar una ficha de casa.",
  MUST_BREAK_BLOCKADE: "Con un 6 tienes que abrir tu barrera.",
  NEED_FIVE_TO_EXIT: "Para sacar una ficha de casa necesitas un 5.",
  EXACT_ROLL_REQUIRED: "Para llegar a la meta necesitas la tirada exacta.",
  BLOCKADE_IN_PATH: "Hay una barrera en el camino.",
  CELL_FULL: "Esa casilla ya está llena.",
  SAFE_CELL_FULL: "Esa casilla ya está llena.",
  EXIT_FULL: "Tu salida ya está llena.",
  OWN_BLOCKADE_ON_EXIT: "Ya tienes dos fichas en tu salida.",
  PIECE_FINISHED: "Esa ficha ya está en la meta.",
  NOT_YOUR_TURN: "Ahora no es tu turno.",
  GAME_FINISHED: "La partida ha terminado.",
};

/** Mensaje para una acción rechazada (de `LiveGameController.act`), sin códigos internos. */
export function actionErrorText(error: HumanActionError, extra: { reason?: string; retryAfterMs?: number } = {}): string {
  switch (error) {
    case "illegal_action":
      return (extra.reason && REASONS[extra.reason as EngineError]) || "Esa jugada no está permitida ahora.";
    case "no_seat":
      return "Ya no puedes jugar en esta partida desde este navegador (el acceso ha caducado o es de otra partida). Puedes seguir viéndola.";
    case "not_your_turn":
      return "Ahora no es tu turno.";
    case "conflict":
      return "Había otra jugada en curso o la partida ha cambiado. Ya está actualizada.";
    case "finished":
      return "La partida ha terminado.";
    case "rate_limited": {
      const seconds = Math.max(1, Math.ceil((extra.retryAfterMs ?? 5000) / 1000));
      return `Demasiadas jugadas seguidas. Espera ${seconds} s y vuelve a intentarlo.`;
    }
    case "network":
      return "Se ha perdido la conexión. La partida se ha actualizado: comprueba si tu jugada se aplicó antes de repetirla.";
    case "unavailable":
      return "No se ha podido enviar la jugada. Inténtalo de nuevo.";
    case "busy":
      return "Espera a que termine la jugada en curso.";
    case "stopped":
      return "La partida ya no está activa.";
    case "turn_expired":
      return "Se acabó el tiempo: el sistema ha jugado por ti.";
  }
}

/**
 * ¿Tiene este navegador el asiento de la partida? Pregunta al servidor con una petición del mismo origen
 * (GET /api/games/[id]/seat): la cookie es HttpOnly (JavaScript no puede leerla) y SameSite=Strict, así que
 * al llegar desde un enlace de otro sitio (WhatsApp, correo…) la carga inicial no la envía —tampoco al
 * recargar esa pestaña—, pero esta petición sí. Ante cualquier fallo, `false` (solo mirar).
 */
export async function checkSeat(fetchFn: typeof fetch, gameId: string): Promise<boolean> {
  try {
    const response = await fetchFn(`/api/games/${gameId}/seat`, { cache: "no-store", credentials: "same-origin" });
    if (!response.ok) return false;
    const body = (await response.json().catch(() => null)) as { seated?: unknown } | null;
    return body?.seated === true;
  } catch {
    return false;
  }
}

// ─── Plazo de 60 s del turno humano (solo presentación) ──────────────────────

/** Lo que muestra la cuenta atrás: segundos que faltan y si se ha agotado. `null`: no hay plazo que mostrar. */
export interface CountdownView {
  seconds: number;
  limitSeconds: number;
  timeUp: boolean;
}

/**
 * Segundos que faltan (redondeados hacia arriba: «1 s» hasta el último instante) a partir del plazo del controlador
 * (`deadlineAt` en su reloj monótono, calculado con `deadline − serverTime` de PostgreSQL) y la lectura de ese mismo
 * reloj. Se agota al llegar a cero o cuando el controlador ya ha pedido al servidor que juegue.
 */
export function countdownView(timer: { deadlineAt: number; limitMs: number; expired: boolean } | null, nowMs: number): CountdownView | null {
  if (!timer) return null;
  const seconds = Math.max(0, Math.ceil((timer.deadlineAt - nowMs) / 1000));
  return { seconds, limitSeconds: Math.round(timer.limitMs / 1000), timeUp: timer.expired || seconds === 0 };
}

/** Texto de la cuenta atrás para quien juega o para quien mira. */
export function countdownText(view: CountdownView, role: PlayerRole): string {
  if (view.timeUp) return role === "player" ? "Se acabó el tiempo: el sistema juega por ti…" : "Se acabó el tiempo: el sistema juega por el jugador…";
  return role === "player" ? `Te quedan ${view.seconds} s` : `Al jugador le quedan ${view.seconds} s`;
}
