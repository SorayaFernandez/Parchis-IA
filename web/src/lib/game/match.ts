// Partida de un jugador humano contra tres personajes IA (dominio puro).
// Sin dependencias de servidor, React, BD ni servicios externos: solo el motor y el catálogo de personajes.
//
// Decisiones (primera versión):
// - El humano elige uno de los cuatro colores. El personaje de ese color no participa; los otros tres
//   conservan su color, su personalidad y su estrategia (los ids y colores del catálogo no cambian).
// - El humano tiene el id interno `human` (nunca coincide con el formato `ai-…` de los personajes) y
//   se muestra como «Tú». Sin nombres personalizables ni perfiles.
// - El motor no cambia: `createGame` asigna los colores por posición (`COLORS[i]`), así que basta con
//   poner a cada jugador en la posición de su color. Las reglas, los turnos (`TURN_ORDER`) y la
//   validación son exactamente los de una partida entre cuatro personajes.

import {
  COLORS,
  createGame,
  getAvailableMoves,
  type Color,
  type GameState,
  type Player,
  type PlayerId,
} from "@/lib/engine";
import { CHARACTERS, CHARACTER_NAMES, getCharacter } from "./characters";

/** Id interno del jugador humano. */
export const HUMAN_ID: PlayerId = "human";

/** Nombre visible del jugador humano. */
export const HUMAN_NAME = "Tú";

/**
 * Nombres visibles de todos los jugadores posibles: los cuatro personajes y el humano. Sirve como mapa
 * `names` de `describeEvent`, `PlayersPanel` o `DicePanel` en cualquier partida.
 */
export const PLAYER_NAMES: Readonly<Record<PlayerId, string>> = Object.freeze({
  ...CHARACTER_NAMES,
  [HUMAN_ID]: HUMAN_NAME,
});

/** Nombre del jugador humano para quien solo mira la partida (no es «tú»). */
export const HUMAN_SPECTATOR_NAME = "Jugador";

/** Nombres para quien solo mira: los personajes por su nombre y el jugador humano como «Jugador». */
export const SPECTATOR_NAMES: Readonly<Record<PlayerId, string>> = Object.freeze({
  ...CHARACTER_NAMES,
  [HUMAN_ID]: HUMAN_SPECTATOR_NAME,
});

/** El valor es uno de los cuatro colores del motor (para validar la elección del usuario). */
export function isColor(value: unknown): value is Color {
  return typeof value === "string" && (COLORS as readonly string[]).includes(value);
}

/** El jugador es el humano. */
export const isHumanPlayer = (playerId: PlayerId): boolean => playerId === HUMAN_ID;

/** El jugador es un personaje del catálogo (puede hablar en el chat y lo mueve la IA). */
export const isCharacterPlayer = (playerId: PlayerId): boolean => getCharacter(playerId) !== undefined;

/**
 * Ids de los jugadores de una partida contra la IA, en el orden de `COLORS`: el humano en la posición de su
 * color y, en las demás, el personaje de ese color. Así `createGame` da a cada uno su color.
 */
export function matchPlayerIds(humanColor: Color): PlayerId[] {
  if (!isColor(humanColor)) throw new RangeError(`Color no válido: ${String(humanColor)}`);
  return COLORS.map((color) => {
    if (color === humanColor) return HUMAN_ID;
    const character = CHARACTERS.find((c) => c.color === color);
    // El catálogo valida al cargar que hay un personaje por color, en el orden de COLORS.
    if (!character) throw new Error(`No hay personaje para el color ${color}`);
    return character.id;
  });
}

/** Estado inicial de una partida del humano (con el color elegido) contra los otros tres personajes. */
export function createHumanMatch(humanColor: Color): GameState {
  return createGame(matchPlayerIds(humanColor));
}

/** El jugador humano de la partida, o `null` si es una partida entre personajes. */
export function getHumanPlayer(state: GameState): Player | null {
  return state.players.find((p) => p.id === HUMAN_ID) ?? null;
}

/** La partida tiene un jugador humano. */
export const isHumanMatch = (state: GameState): boolean => getHumanPlayer(state) !== null;

/** Color del humano, o `null` si la partida no tiene humano. */
export const getHumanColor = (state: GameState): Color | null => getHumanPlayer(state)?.color ?? null;

/** La partida sigue y le toca al humano (ni la IA ni el avance automático deben jugar por él). */
export function isHumanTurn(state: GameState): boolean {
  return state.status === "playing" && state.turn === HUMAN_ID;
}

/** El humano puede tirar el dado: es su turno y no tiene dado ni bonus pendiente. */
export function canHumanRoll(state: GameState): boolean {
  return isHumanTurn(state) && state.dice === null && state.pendingBonus === null;
}

/**
 * Fichas que el humano puede mover ahora (índices). Vacío si no es su turno o aún debe tirar.
 * Es exactamente `getAvailableMoves` del motor: con las obligaciones del 5 y del 6 y el bonus pendiente.
 */
export function humanMovablePieces(state: GameState): number[] {
  if (!isHumanTurn(state)) return [];
  return getAvailableMoves(state);
}

/** Nombres visibles de los jugadores de esta partida (personajes por su nombre, el humano como «Tú»). */
export function playerNames(state: GameState): Record<PlayerId, string> {
  return Object.fromEntries(state.players.map((p) => [p.id, PLAYER_NAMES[p.id] ?? p.id]));
}
