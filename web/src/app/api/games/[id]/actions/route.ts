// POST /api/games/[id]/actions — acción del jugador humano (tirar o mover) en su turno.
// Cuerpo (estricto): { "expectedVersion": <entero ≥ 1>, "action": { "type": "roll" } | { "type": "move", "pieceIndex": 0..3 } }.
// El jugador sale SOLO del asiento (cookie `__Host-parchis_seat` firmada para esta partida): nunca del cliente,
// que tampoco puede enviar el valor del dado (lo genera el servidor). Campos de más → 400.
// 200: { id, version, status, winner, action, events, state } (la misma forma que /advance; con `turnTimer` si la
// nueva versión sigue siendo turno del humano, p. ej. tras tirar) y el asiento renovado.
// 403 no_seat (sin asiento válido para esta partida) · 404 · 409 not_your_turn | version_conflict | turn_in_progress |
// lease_expired | game_finished (con currentVersion si se conoce) | turn_expired (el plazo de 60 s de la fase ya
// había vencido según PostgreSQL: la acción se rechaza y el servidor ha jugado por el humano con la estrategia
// local; `currentVersion` es la versión nueva y `turnTimer` el plazo de la fase siguiente si le sigue tocando) · 422 illegal_action (con `reason`, el código del
// motor) · 429/503 límites · 503 human_mode_unavailable (sin GAME_SEAT_SECRET) · 503 storage_unavailable.
// El asiento solo se renueva tras confirmar la acción (200); nunca en una respuesta de error.

import { randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import { PIECES_PER_PLAYER } from "@/lib/engine";
import { isChatCandidate } from "@/lib/chat/director";
import { scheduleDrain } from "@/lib/chat/schedule";
import { EngineRejectedActionError } from "@/lib/game/advance";
import { humanAct } from "@/lib/game/humanAction";
import { getGamesRepository } from "@/lib/game/repository";
import { logTurnClockError } from "@/lib/game/turnClockLog";
import { timerAfterCommit } from "@/lib/game/turnTimer";
import { readSeatConfig, requestHasSeat, seatCookie, signSeat } from "@/lib/game/seat";
import { NO_STORE, errorResponse, handleRouteError } from "@/lib/http/responses";
import { guardAction } from "@/lib/security/guards";
import { checkSameOriginJsonPost } from "@/lib/security/sameOrigin";

const BodySchema = z.strictObject({
  expectedVersion: z.number().int().min(1),
  action: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("roll") }),
    z.strictObject({ type: z.literal("move"), pieceIndex: z.number().int().min(0).max(PIECES_PER_PLAYER - 1) }),
  ]),
});

async function readBody(request: Request) {
  try {
    return BodySchema.safeParse(JSON.parse(await request.text()));
  } catch {
    return null;
  }
}

const nowSec = () => Math.floor(Date.now() / 1000);

export async function POST(request: Request, ctx: RouteContext<"/api/games/[id]/actions">) {
  const { id } = await ctx.params;

  // Solo desde la propia aplicación y con cuerpo JSON (403/415); antes de los límites y sin tocar la BD.
  const rejected = checkSameOriginJsonPost(request);
  if (rejected) return rejected;

  // Límite por IP + partida, antes de cualquier otro trabajo (si el proveedor falla, se deja pasar).
  const limited = await guardAction(request, id);
  if (limited) return limited;

  const seat = readSeatConfig(process.env);
  if (!seat.enabled) {
    console.error(`[POST /api/games/[id]/actions] modo humano desactivado: ${seat.reason}`);
    return errorResponse(503, "human_mode_unavailable", "El modo de juego contra la IA no está disponible ahora mismo.");
  }
  // El asiento debe ser de ESTA partida. Nunca se dice por qué falla (formato, otra partida, caducado o firma).
  if (!requestHasSeat(request, seat.secret, id, nowSec())) {
    return errorResponse(403, "no_seat", "No juegas en esta partida.");
  }

  const body = await readBody(request);
  if (!body?.success) {
    return errorResponse(
      400,
      "invalid_body",
      'Envía { "expectedVersion": <entero ≥ 1>, "action": { "type": "roll" } o { "type": "move", "pieceIndex": 0..3 } }.',
    );
  }

  try {
    const result = await humanAct(id, body.data.expectedVersion, body.data.action, {
      repository: getGamesRepository(),
      rollDie: () => randomInt(1, 7), // 1..6, solo en el servidor
      newToken: () => randomUUID(),
      onTurnClockError: (error) => logTurnClockError(error),
    });

    switch (result.kind) {
      case "advanced": {
        const { game, action, events } = result;
        // Como en /advance: si la versión tiene algo que comentar, el chat se procesa tras responder.
        if (isChatCandidate(events, game.version)) scheduleDrain(game.id);
        // Si le sigue tocando (p. ej., tras tirar), el plazo de 60 s de la fase nueva, desde la confirmación.
        const turnTimer = timerAfterCommit(game);
        // Solo aquí (acción confirmada) se renueva el asiento: 24 h desde la última acción.
        return Response.json(
          { id: game.id, version: game.version, status: game.status, winner: game.winner, action, events, state: game.state, ...(turnTimer ? { turnTimer } : {}) },
          { headers: { ...NO_STORE, "Set-Cookie": seatCookie(signSeat(seat.secret, game.id, nowSec())) } },
        );
      }
      case "not_found":
        return errorResponse(404, "not_found", "La partida no existe.");
      case "game_finished":
        return conflict("game_finished", "La partida ha terminado.", result.version);
      case "version_conflict":
        return conflict("version_conflict", "La partida ya no está en esa versión.", result.currentVersion);
      case "turn_in_progress":
        return conflict("turn_in_progress", "Otro proceso está resolviendo este turno.");
      case "lease_expired":
        return conflict("lease_expired", "La reserva del turno caducó; no se ha guardado nada.");
      case "not_your_turn":
        return conflict("not_your_turn", "No es tu turno.", result.version);
      case "turn_expired": {
        // La acción llegó tarde: no se aplica. La automática ya está confirmada (como en /advance). Sin renovar el
        // asiento: solo lo renueva una acción del jugador.
        const { game, events } = result;
        if (isChatCandidate(events, game.version)) scheduleDrain(game.id);
        const turnTimer = timerAfterCommit(game);
        return conflict("turn_expired", "Se acabó tu tiempo: el servidor ha jugado por ti.", game.version, turnTimer ? { turnTimer } : undefined);
      }
      case "illegal_action":
        return Response.json(
          { error: { code: "illegal_action", message: "Esa jugada no está permitida ahora." }, reason: result.reason, currentVersion: result.version },
          { status: 422, headers: NO_STORE },
        );
      case "awaiting_human":
        // Solo lo produce el avance de la IA (no este endpoint).
        console.error("[POST /api/games/[id]/actions] resultado inesperado:", result.kind);
        return errorResponse(500, "internal_error", "Error inesperado.");
    }
  } catch (error) {
    if (error instanceof EngineRejectedActionError) {
      console.error("[POST /api/games/[id]/actions]", error.message);
      return errorResponse(500, "internal_error", "No se ha podido aplicar la acción.");
    }
    return handleRouteError("POST /api/games/[id]/actions", error);
  }
}

/** 409 con la versión actual cuando se conoce (para que el cliente se sincronice). */
function conflict(code: string, message: string, currentVersion?: number, extra?: Record<string, unknown>): Response {
  return Response.json(
    { error: { code, message }, ...(currentVersion === undefined ? {} : { currentVersion }), ...extra },
    { status: 409, headers: NO_STORE },
  );
}
