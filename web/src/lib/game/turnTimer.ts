// Plazo del turno humano (sin dependencias de servidor; lo pueden usar el servidor y el navegador).
//
// - Cada fase del turno del humano (tirar o mover) tiene HUMAN_TURN_LIMIT_MS desde que empezó: desde
//   `updated_at` de la versión actual, que fija PostgreSQL (`games_guard`, con `now()`) al confirmar la acción
//   anterior. Las reservas y liberaciones no lo cambian, así que recargar, abrir otra pestaña o un intento
//   fallido nunca reinician el plazo.
// - Si vence, el servidor juega por el humano con la estrategia local (nunca el LLM): tira el dado o mueve.
//   Solo cuando alguien pide el avance (diferido: sin navegadores, no se juega nada en segundo plano).
// - El vencimiento lo compara PostgreSQL (`game_turn_clock`, `9.0-turn-clock.sql`). Aquí solo se calcula, a
//   partir de una hora de PostgreSQL, la información que se envía al cliente.

import { z } from "zod";
import type { GameState } from "@/lib/engine";
import { isHumanTurn } from "./match";

/** Plazo de cada fase del turno humano (tirar o mover). */
export const HUMAN_TURN_LIMIT_MS = 60_000;

/**
 * Plazo de la fase actual para el cliente: cuándo vence y la hora de PostgreSQL en el momento de la respuesta
 * (el cliente calcula lo que falta como `deadline − serverTime`, sin depender de su reloj). ISO 8601.
 */
export interface TurnTimer {
  deadline: string;
  serverTime: string;
  limitMs: number;
}

export const TurnTimerSchema = z.strictObject({
  deadline: z.iso.datetime({ offset: true }),
  serverTime: z.iso.datetime({ offset: true }),
  limitMs: z.number().int().positive(),
});

/** `turnTimer` de una respuesta de la API (409 awaiting_human o 200), o `null` si no lo trae o no es válido. */
export function parseTurnTimer(body: unknown): TurnTimer | null {
  const raw = (body as { turnTimer?: unknown } | null)?.turnTimer;
  const parsed = TurnTimerSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Instante (ms) de una marca de tiempo de PostgreSQL (`2026-12-01T10:00:00.123456+00:00`) redondeado HACIA
 * ARRIBA al milisegundo: el plazo que se anuncia nunca es anterior al que comprueba PostgreSQL.
 */
export function pgTimestampCeilMs(timestamp: string): number {
  const ms = Date.parse(timestamp);
  if (Number.isNaN(ms)) throw new RangeError("Marca de tiempo no válida");
  const fraction = /\.\d{3}(\d+)/.exec(timestamp)?.[1];
  return fraction && /[1-9]/.test(fraction) ? ms + 1 : ms;
}

/**
 * Plazo tras una acción confirmada: si la nueva versión es turno del humano, vence `limitMs` después de su
 * `updatedAt` (hora de PostgreSQL de la confirmación, que también es la `serverTime` de la respuesta).
 * `null` si no le toca al humano (partidas entre personajes, turno de la IA o partida terminada).
 */
export function timerAfterCommit(game: { state: GameState; updatedAt: string }, limitMs = HUMAN_TURN_LIMIT_MS): TurnTimer | null {
  if (!isHumanTurn(game.state) || Number.isNaN(Date.parse(game.updatedAt))) return null;
  return {
    deadline: new Date(pgTimestampCeilMs(game.updatedAt) + limitMs).toISOString(),
    serverTime: new Date(Date.parse(game.updatedAt)).toISOString(),
    limitMs,
  };
}
