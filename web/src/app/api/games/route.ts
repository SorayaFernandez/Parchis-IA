// POST /api/games — crea una partida y la guarda en Supabase.
// - Cuerpo vacío o `{}`: los cuatro personajes IA. Respuesta 201: { id, version }. Al crearla, uno de los cuatro
//   saluda en el chat (frase local, una sola vez; ver `lib/chat/welcome.ts`); si eso falla, se crea igual.
// - `{ "mode": "human", "color": "pink" | "purple" | "green" | "blue" }`: el jugador humano con ese color contra
//   los otros tres personajes (el del color elegido no participa). Respuesta 201: { id, version } y la cookie
//   del asiento (`__Host-parchis_seat`, HttpOnly, Secure, SameSite=Strict), que sustituye a cualquier asiento
//   anterior. Sin `GAME_SEAT_SECRET` válido: 503 `human_mode_unavailable`, sin crear nada. Al crearla, uno de los tres
//   personajes saluda en el chat (frase local, una sola vez; ver `lib/chat/welcome.ts`). Si eso falla, la partida
//   se crea igual (sin bienvenida).
// Cualquier otro cuerpo (campos de más, otro modo, color no válido): 400.

import { randomInt } from "node:crypto";
import { z } from "zod";
import { logChatError } from "@/lib/chat/log";
import { chooseWelcome } from "@/lib/chat/welcome";
import { getWelcomeWriter } from "@/lib/chat/welcomeStore";
import { COLORS, createGame, type Color } from "@/lib/engine";
import { CHARACTER_IDS } from "@/lib/game/characters";
import { createHumanMatch } from "@/lib/game/match";
import { getGamesRepository } from "@/lib/game/repository";
import { readSeatConfig, seatCookie, signSeat } from "@/lib/game/seat";
import { NO_STORE, errorResponse, handleRouteError } from "@/lib/http/responses";
import { guardCreate } from "@/lib/security/guards";
import { checkSameOriginJsonPost } from "@/lib/security/sameOrigin";

const HumanBodySchema = z.strictObject({
  mode: z.literal("human"),
  color: z.enum(COLORS as [Color, ...Color[]]),
});

type CreateRequest = { mode: "ai" } | { mode: "human"; color: Color };

/** Cuerpo vacío o `{}` → partida de IA; `{ mode: "human", color }` → humano. Cualquier otra cosa: `null` (400). */
async function readBody(request: Request): Promise<CreateRequest | null> {
  const text = (await request.text()).trim();
  if (text === "") return { mode: "ai" };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (z.strictObject({}).safeParse(json).success) return { mode: "ai" };
  const human = HumanBodySchema.safeParse(json);
  return human.success ? { mode: "human", color: human.data.color } : null;
}

export async function POST(request: Request) {
  // Solo desde la propia aplicación y con cuerpo JSON (403/415); antes de los límites y sin tocar la BD.
  const rejected = checkSameOriginJsonPost(request);
  if (rejected) return rejected;

  // Límite por IP antes de cualquier trabajo (429 con Retry-After; 503 si el proveedor no responde).
  const limited = await guardCreate(request);
  if (limited) return limited;

  const body = await readBody(request);
  if (!body) {
    return errorResponse(
      400,
      "invalid_body",
      'Envía un cuerpo vacío o {} (partida entre personajes) o { "mode": "human", "color": "pink" | "purple" | "green" | "blue" }.',
    );
  }

  try {
    if (body.mode === "ai") {
      const game = await getGamesRepository().create(createGame([...CHARACTER_IDS]));
      await postWelcome(game.id, game.state);
      return Response.json({ id: game.id, version: game.version }, { status: 201, headers: NO_STORE });
    }

    // Modo humano: sin secreto válido no se crea nada (el asiento no se podría emitir ni comprobar).
    const seat = readSeatConfig(process.env);
    if (!seat.enabled) {
      console.error(`[POST /api/games] modo humano desactivado: ${seat.reason}`);
      return errorResponse(503, "human_mode_unavailable", "El modo de juego contra la IA no está disponible ahora mismo.");
    }
    const game = await getGamesRepository().create(createHumanMatch(body.color));
    await postWelcome(game.id, game.state);
    const token = signSeat(seat.secret, game.id, Math.floor(Date.now() / 1000));
    return Response.json(
      { id: game.id, version: game.version },
      { status: 201, headers: { ...NO_STORE, "Set-Cookie": seatCookie(token) } },
    );
  } catch (error) {
    return handleRouteError("POST /api/games", error);
  }
}

/**
 * Saludo de uno de los personajes que juegan al empezar (frase local: sin LLM ni Upstash). Se guarda antes de responder,
 * así la página de la partida ya lo trae. Nunca impide crear la partida: un fallo solo se registra.
 */
async function postWelcome(gameId: string, state: Parameters<typeof chooseWelcome>[0]) {
  try {
    const message = chooseWelcome(state, () => randomInt(0, 2 ** 32) / 2 ** 32);
    if (message) await getWelcomeWriter().insert(gameId, message);
  } catch (error) {
    logChatError("bienvenida", error);
  }
}
