// Asiento del jugador humano: token firmado con HMAC en una cookie HttpOnly, Secure y SameSite=Strict.
// Sin cuentas, sesiones ni almacenamiento: el token solo dice «quien lo tiene juega como `human` en la partida
// <id> hasta <exp>», y solo el servidor (que conoce `GAME_SEAT_SECRET`) puede emitirlo.
//
// - Formato: `v1.<gameId>.<exp>.<firma>`; `exp` en segundos Unix; firma = HMAC-SHA256 en base64url de
//   `parchis-seat|v1|<gameId>|human|<exp>` (el prefijo impide reutilizar la firma en otro contexto).
// - Una sola cookie (`__Host-parchis_seat`): crear otra partida humana sustituye el asiento anterior.
// - Vida: 24 h (la de una partida abandonada). Se renueva solo tras confirmar una acción humana.
// - La verificación nunca dice por qué falla (formato, partida, caducidad o firma): «sin asiento».

import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { HUMAN_ID } from "./match";

export const SEAT_COOKIE = "__Host-parchis_seat";

/** Vida del asiento (y Max-Age de la cookie): 24 h sin actividad. */
export const SEAT_TTL_SEC = 24 * 60 * 60;

/** Margen de reloj aceptado al verificar un `exp` futuro (instancias con relojes ligeramente distintos). */
const CLOCK_SKEW_SEC = 60;

/** Longitud mínima del secreto (p. ej., `openssl rand -hex 32` da 64 caracteres). */
export const SEAT_SECRET_MIN_LENGTH = 32;

const VERSION = "v1";
const CONTEXT = "parchis-seat";
const TOKEN = /^v1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})$/;

type Env = Readonly<Record<string, string | undefined>>;

export type SeatConfig =
  | { enabled: true; secret: string }
  | { enabled: false; reason: "missing_secret" | "short_secret" | "public_secret" };

/**
 * Configuración del asiento. Nunca lanza ni devuelve el valor del secreto en los motivos. Si el secreto falta,
 * es corto o existe una variable pública con ese nombre, el modo humano queda desactivado (el modo IA no cambia).
 */
export function readSeatConfig(env: Env): SeatConfig {
  if (env.NEXT_PUBLIC_GAME_SEAT_SECRET !== undefined) return { enabled: false, reason: "public_secret" };
  const secret = env.GAME_SEAT_SECRET?.trim();
  if (!secret) return { enabled: false, reason: "missing_secret" };
  if (secret.length < SEAT_SECRET_MIN_LENGTH) return { enabled: false, reason: "short_secret" };
  return { enabled: true, secret };
}

const signature = (secret: string, gameId: string, exp: number) =>
  createHmac("sha256", secret).update(`${CONTEXT}|${VERSION}|${gameId}|${HUMAN_ID}|${exp}`).digest();

/** Token del asiento humano de `gameId`, válido hasta `nowSec + SEAT_TTL_SEC`. */
export function signSeat(secret: string, gameId: string, nowSec: number): string {
  if (!z.uuid().safeParse(gameId).success) throw new RangeError("Id de partida no válido");
  const exp = Math.floor(nowSec) + SEAT_TTL_SEC;
  return `${VERSION}.${gameId.toLowerCase()}.${exp}.${signature(secret, gameId.toLowerCase(), exp).toString("base64url")}`;
}

/**
 * ¿El token da el asiento humano de `gameId` ahora? Comprueba el formato exacto, la partida, la caducidad
 * (y que no caduque más tarde de lo que permite la vida del asiento) y la firma, en tiempo constante.
 */
export function verifySeat(secret: string, token: string | null | undefined, gameId: string, nowSec: number): boolean {
  if (typeof token !== "string" || token.length > 200) return false;
  const match = TOKEN.exec(token);
  if (!match) return false;
  const [, tokenGame, expText, sig] = match;
  if (tokenGame !== gameId.toLowerCase()) return false;
  const exp = Number(expText);
  if (!Number.isSafeInteger(exp) || exp <= nowSec || exp > nowSec + SEAT_TTL_SEC + CLOCK_SKEW_SEC) return false;
  const given = Buffer.from(sig, "base64url");
  const expected = signature(secret, tokenGame, exp);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Cabecera `Set-Cookie` con el asiento: HttpOnly, Secure, SameSite=Strict, Path=/ y 24 h. */
export function seatCookie(token: string): string {
  return `${SEAT_COOKIE}=${token}; Path=/; Max-Age=${SEAT_TTL_SEC}; HttpOnly; Secure; SameSite=Strict`;
}

/** Valores de la cookie del asiento en una cabecera `Cookie` (normalmente uno; puede no haber ninguno). */
export function readSeatCookies(cookieHeader: string | null): string[] {
  if (!cookieHeader) return [];
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${SEAT_COOKIE}=`))
    .map((part) => part.slice(SEAT_COOKIE.length + 1));
}

/** La petición trae un asiento humano válido para `gameId`. */
export function requestHasSeat(request: Request, secret: string, gameId: string, nowSec: number): boolean {
  return readSeatCookies(request.headers.get("cookie")).some((token) => verifySeat(secret, token, gameId, nowSec));
}

/**
 * Para una página (Server Component): ¿traen estas cabeceras el asiento de `gameId`? Con el modo humano sin
 * configurar, nunca. El token se verifica aquí y nunca se envía al navegador.
 */
export function headersHaveSeat(headers: Headers, gameId: string, env: Env, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const config = readSeatConfig(env);
  if (!config.enabled) return false;
  return readSeatCookies(headers.get("cookie")).some((token) => verifySeat(config.secret, token, gameId, nowSec));
}
