// Mensaje de bienvenida al empezar una partida (puro: sin servidor ni red).
//
// Al crear una partida, uno de los personajes que juegan saluda en el chat con una frase local (sin LLM): uno de los
// tres rivales en el modo «tú contra tres» y uno de los cuatro en las partidas entre personajes (desde el
// 2026-12-01; antes, solo en el modo humano). Se guarda una sola vez, en la creación (POST /api/games), como el
// mensaje de la versión 1 con `seq` 0: el procesador del chat nunca escribe en la versión 1 (la cola solo recibe versiones confirmadas, desde la
// 2) y `game_messages` tiene UNIQUE (game_id, version, seq), así que no puede duplicarse.
//
// Frases: cortas y naturales, del estilo de cada personaje (ver «Normas de lenguaje vigentes» en CLAUDE.md): Brava
// directa y con ganas, Don Ernesto de usted y sin exclamaciones, Abuela Pilar cariñosa («hijos» al grupo) y Chispa
// espontáneo. Sin coletillas del registro, sin nombres ni afirmaciones sobre la partida.

import type { GameState } from "@/lib/engine";
import { isCharacterPlayer } from "@/lib/game/match";
import type { NewChatMessage } from "./schemas";

/** Versión y orden del mensaje de bienvenida (la creación de la partida). */
export const WELCOME_VERSION = 1;
export const WELCOME_SEQ = 0;

/** Frases de bienvenida de cada personaje (`ai-…`). */
export const WELCOME_LINES: Readonly<Record<string, readonly string[]>> = {
  "ai-pink": [
    "¡Mucha suerte a todos! La vais a necesitar.",
    "¡Venga, a jugar! Que gane el mejor.",
    "¡Empezamos! Hoy vengo con ganas.",
    "¡A ver quién gana esta partida!",
  ],
  "ai-purple": [
    "Les deseo una buena partida.",
    "Que gane el mejor. Suerte a todos.",
    "Empecemos. Espero que sea una partida interesante.",
    "Mucha suerte a todos. Jueguen con calma.",
  ],
  "ai-green": [
    "Ay, qué ilusión. Mucha suerte, hijos.",
    "Espero que tengamos una buena partida, hijos.",
    "A ver qué tal se nos da hoy. Suerte a todos.",
    "Venga, hijos, a disfrutar de la partida.",
  ],
  "ai-blue": [
    "¡Hola a todos! A ver qué tal se nos da hoy.",
    "¡Qué ganas de jugar! Mucha suerte.",
    "¡Empezamos! Que sea una buena partida.",
    "¡Suerte a todos! Esto va a estar reñido.",
  ],
};

/** Elemento `random()` en [0, 1) → índice de una lista de `n` (acotado, también con valores fuera de rango). */
const pick = (n: number, r: number) => Math.min(n - 1, Math.max(0, Math.floor((Number.isFinite(r) ? r : 0) * n)));

/**
 * Mensaje de bienvenida de una partida recién creada: uno de los personajes que juegan (nunca el humano), al azar,
 * con una de sus frases, al azar. `null` si no juega ningún personaje.
 */
export function chooseWelcome(state: GameState, random: () => number): NewChatMessage | null {
  const speakers = state.players.map((p) => p.id).filter((id) => isCharacterPlayer(id) && (WELCOME_LINES[id]?.length ?? 0) > 0);
  if (speakers.length === 0) return null;
  const speaker = speakers[pick(speakers.length, random())];
  const lines = WELCOME_LINES[speaker];
  return {
    version: WELCOME_VERSION,
    seq: WELCOME_SEQ,
    character_id: speaker,
    // La lista de disparadores de `game_messages` está cerrada en el SQL: un saludo es un comentario de ambiente.
    trigger: "ambient",
    reply_to_seq: null,
    text: lines[pick(lines.length, random())],
    source: "local",
  };
}
