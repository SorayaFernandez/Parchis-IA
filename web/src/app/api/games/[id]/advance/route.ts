// POST /api/games/[id]/advance — aplica UNA acción (tirar o mover) del personaje en turno.
// Cuerpo: { "expectedVersion": <versión que tiene el cliente> }.
// 200: { id, version, status, winner, action, events, state } y, si la nueva versión es turno del jugador humano,
// `turnTimer` ({ deadline, serverTime, limitMs }). El dado se genera aquí, en el servidor.
// 409 (sin cambios en la partida): version_conflict | turn_in_progress | game_finished | lease_expired |
// awaiting_human (le toca al jugador humano y su plazo de 60 s no ha vencido; con `turnTimer` si se conoce).
// Si el plazo del humano ha vencido (hora de PostgreSQL), se juega por él con la estrategia local (200).

import { randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import { isChatCandidate } from "@/lib/chat/director";
import { scheduleDrain } from "@/lib/chat/schedule";
import { EngineRejectedActionError, advanceGame, type AdvanceDeps } from "@/lib/game/advance";
import { readMoveLlmConfig } from "@/lib/game/moveSelector/env";
import { createMoveBreaker, createMoveSelector, type MoveSelector } from "@/lib/game/moveSelector/gateway";
import { logMoveError } from "@/lib/game/moveSelector/log";
import { createLimitedMoveQuota, type MoveQuota } from "@/lib/game/moveSelector/quota";
import { getGatewayLimiter } from "@/lib/llm/gatewayLimiter";
import { logLlmTrace } from "@/lib/llm/trace";
import { getGamesRepository } from "@/lib/game/repository";
import { logTurnClockError } from "@/lib/game/turnClockLog";
import { timerAfterCommit } from "@/lib/game/turnTimer";
import { NO_STORE, errorResponse, handleRouteError } from "@/lib/http/responses";
import { guardAdvance } from "@/lib/security/guards";
import { checkSameOriginJsonPost } from "@/lib/security/sameOrigin";

const BodySchema = z.strictObject({
  expectedVersion: z.number().int().min(1),
});

/** Corte temporal del selector de movimientos, compartido por las peticiones de este proceso (no es el del chat). */
const moveBreaker = createMoveBreaker();

/**
 * Selector estratégico con LLM y su cupo por partida, solo si su configuración lo activa (Vercel Preview
 * o Production, `MOVES_LLM_ENABLED`, clave y modelo exacto) **y** hay Upstash para el limitador global compartido con el
 * chat y el cupo de 20 consultas por partida. Si no,
 * sin selector: se usa la estrategia local como siempre. Un error de configuración se registra sin
 * valores (como mucho una vez por minuto); `off` es lo normal.
 */
function moveSelectorFromEnv(): { moveSelector?: MoveSelector; moveQuota?: MoveQuota; onMoveTrace?: AdvanceDeps["onMoveTrace"] } {
  const config = readMoveLlmConfig(process.env);
  if (!config.enabled) {
    if (config.reason !== "off") logMoveError("configuración", Object.assign(new Error(config.reason), { name: `configuración ${config.reason}` }));
    return {};
  }
  // Sin limitador global (sin Upstash) no se consulta al modelo (falla cerrado).
  const limiter = getGatewayLimiter(process.env);
  if (!limiter) {
    logMoveError("configuración", Object.assign(new Error("sin_upstash"), { name: "configuración sin_upstash" }));
    return {};
  }
  const moveQuota = createLimitedMoveQuota(limiter);
  const moveSelector = createMoveSelector({
    config,
    fetch: (...args) => fetch(...args),
    breaker: moveBreaker,
    onFailure: (error) => logMoveError("selector", error),
    // Un 429 bloquea a todos (chat y movimientos, todas las instancias) durante su Retry-After.
    onRateLimited: (durationMs) => limiter.reportRateLimited(durationMs),
  });
  // Una línea por consulta real al modelo (origen, modelo, duración, motivo y si se guardó). Sin contenido.
  const onMoveTrace: AdvanceDeps["onMoveTrace"] = (trace) => logLlmTrace({ operation: "movimiento", model: config.model, ...trace });
  return { moveSelector, moveQuota, onMoveTrace };
}

async function readBody(request: Request) {
  try {
    return BodySchema.safeParse(JSON.parse(await request.text()));
  } catch {
    return null;
  }
}

export async function POST(request: Request, ctx: RouteContext<"/api/games/[id]/advance">) {
  const { id } = await ctx.params;

  // Solo desde la propia aplicación y con cuerpo JSON (403/415); antes de los límites y sin tocar la BD.
  const rejected = checkSameOriginJsonPost(request);
  if (rejected) return rejected;

  // Límites por IP + partida y por IP (si el proveedor falla, se deja pasar: el servidor ya limita a
  // un avance por versión). Va antes de leer el cuerpo y de tocar la BD.
  const limited = await guardAdvance(request, id);
  if (limited) return limited;

  const body = await readBody(request);
  if (!body?.success) {
    return errorResponse(400, "invalid_body", 'Envía { "expectedVersion": <número entero ≥ 1> }.');
  }

  try {
    const result = await advanceGame(id, body.data.expectedVersion, {
      repository: getGamesRepository(),
      rollDie: () => randomInt(1, 7), // 1..6, solo en el servidor
      newToken: () => randomUUID(),
      random: () => randomInt(0, 2 ** 32) / 2 ** 32, // [0, 1) para el azar acotado de Chispa
      ...moveSelectorFromEnv(),
      signal: request.signal,
      // Los fallos del propio selector ya los registra su `onFailure`; aquí, solo los rechazos de la validación.
      onMoveFallback: (reason) => {
        if (reason !== "fallo del selector") logMoveError("estrategia local", Object.assign(new Error(reason), { name: reason }));
      },
      onTurnClockError: (error) => logTurnClockError(error),
    });

    switch (result.kind) {
      case "advanced": {
        const { game, action, events } = result;
        // La versión ya está en la cola del chat (la encoló PostgreSQL al confirmar). Si tiene algo
        // que comentar, se procesa la cola después de responder: el avance nunca lo espera. Las
        // versiones sin nada que comentar esperan al siguiente lote (no hace falta otra ejecución).
        if (isChatCandidate(events, game.version)) scheduleDrain(game.id);
        // Si ahora le toca al humano, el plazo de su fase (solo en partidas con humano; las demás, sin cambios).
        const turnTimer = timerAfterCommit(game);
        return Response.json(
          { id: game.id, version: game.version, status: game.status, winner: game.winner, action, events, state: game.state, ...(turnTimer ? { turnTimer } : {}) },
          { headers: NO_STORE },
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
      case "awaiting_human":
        // Le toca al jugador humano y su plazo no ha vencido: nadie juega por él. Sin cambiar nada. Con el plazo
        // (si se conoce), para que el cliente vuelva a pedir el avance cuando venza.
        return conflict("awaiting_human", "Es el turno del jugador.", result.version, result.timer ? { turnTimer: result.timer } : undefined);
      case "not_your_turn":
      case "illegal_action":
      case "turn_expired":
        // Solo los produce una acción humana (no este endpoint).
        console.error("[POST /api/games/[id]/advance] resultado inesperado:", result.kind);
        return errorResponse(500, "internal_error", "Error inesperado.");
    }
  } catch (error) {
    if (error instanceof EngineRejectedActionError) {
      console.error("[POST /api/games/[id]/advance]", error.message);
      return errorResponse(500, "internal_error", "No se ha podido aplicar la acción.");
    }
    return handleRouteError("POST /api/games/[id]/advance", error);
  }
}

/** 409 con la versión actual cuando se conoce (para que el cliente se sincronice). */
function conflict(code: string, message: string, currentVersion?: number, extra?: Record<string, unknown>): Response {
  return Response.json(
    { error: { code, message }, ...(currentVersion === undefined ? {} : { currentVersion }), ...extra },
    { status: 409, headers: NO_STORE },
  );
}
