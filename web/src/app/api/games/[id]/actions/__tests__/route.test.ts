// POST /api/games/[id]/actions con el servicio real (`humanAct`) sobre el repositorio en memoria: asiento,
// validación del cuerpo, códigos HTTP, renovación del asiento y concurrencia.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGame, type GameState } from "@/lib/engine";
import { CHARACTER_IDS } from "@/lib/game/characters";
import { HUMAN_ID, createHumanMatch } from "@/lib/game/match";
import { createMemoryRepository } from "@/lib/game/__tests__/memoryRepository";

vi.mock("server-only", () => ({}));

let world = createMemoryRepository();
vi.mock("@/lib/game/repository", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/game/repository")>();
  return { ...original, getGamesRepository: () => world.repository };
});

const scheduleDrain = vi.fn();
vi.mock("@/lib/chat/schedule", () => ({ scheduleDrain: (...args: unknown[]) => scheduleDrain(...args) }));

// El límite de peticiones se controla desde la prueba (el limitador real se prueba en security/).
const guardAction = vi.fn<(request: Request, id: string) => Promise<Response | null>>();
vi.mock("@/lib/security/guards", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/security/guards")>();
  return { ...original, guardAction: (request: Request, id: string) => guardAction(request, id) };
});

// El dado del servidor, controlable desde la prueba (el resto de node:crypto, real).
let dieValue = 5;
vi.mock("node:crypto", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:crypto")>();
  return { ...original, randomInt: (min: number, max: number) => (max === 7 && min === 1 ? dieValue : original.randomInt(min, max)) };
});

const { POST } = await import("../route");
const { SEAT_COOKIE, signSeat, verifySeat } = await import("@/lib/game/seat");

const SECRET = "k".repeat(64);
const nowSec = () => Math.floor(Date.now() / 1000);

async function newGame(state: GameState = createHumanMatch("pink")) {
  const game = await world.repository.create(state);
  return game.id;
}

const seatFor = (id: string, secret = SECRET, at = nowSec()) => `${SEAT_COOKIE}=${signSeat(secret, id, at)}`;

function send(id: string, body: unknown, { cookie, headers = {} }: { cookie?: string; headers?: Record<string, string> } = {}) {
  return POST(
    new Request(`http://localhost/api/games/${id}/actions`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "Content-Type": "application/json", Origin: "http://localhost", ...(cookie ? { cookie } : {}), ...headers },
    }),
    { params: Promise.resolve({ id }) },
  );
}

const roll = (expectedVersion: number) => ({ expectedVersion, action: { type: "roll" } });

beforeEach(() => {
  world = createMemoryRepository();
  dieValue = 5;
  scheduleDrain.mockReset();
  guardAction.mockReset().mockResolvedValue(null);
  vi.stubEnv("GAME_SEAT_SECRET", SECRET);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/games/[id]/actions", () => {
  it("tira y mueve con el asiento: 200 con la forma de /advance, dado del servidor y asiento renovado", async () => {
    const id = await newGame();
    const rolled = await send(id, roll(1), { cookie: seatFor(id) });
    expect(rolled.status).toBe(200);
    expect(rolled.headers.get("cache-control")).toBe("no-store");
    const body = await rolled.json();
    // Tras tirar le sigue tocando al humano: el plazo de 60 s de la fase de mover, desde la confirmación.
    expect(Object.keys(body).sort()).toEqual(["action", "events", "id", "state", "status", "turnTimer", "version", "winner"]);
    expect(body).toMatchObject({ id, version: 2, status: "playing", winner: null, action: { type: "roll", playerId: HUMAN_ID, value: 5 } });
    expect(Date.parse(body.turnTimer.deadline) - Date.parse(body.turnTimer.serverTime)).toBe(60_000);
    expect(body.turnTimer.limitMs).toBe(60_000);

    const setCookie = rolled.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^__Host-parchis_seat=v1\./);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Strict");
    const renewed = setCookie.split(";")[0].slice(SEAT_COOKIE.length + 1);
    expect(verifySeat(SECRET, renewed, id, nowSec())).toBe(true);

    const moved = await send(id, { expectedVersion: 2, action: { type: "move", pieceIndex: 0 } }, { cookie: seatFor(id) });
    expect(moved.status).toBe(200);
    const movedBody = await moved.json();
    expect(movedBody.events[0]).toMatchObject({ type: "piece_moved", playerId: HUMAN_ID, pieceIndex: 0 });
    expect(movedBody).not.toHaveProperty("turnTimer"); // con un 5, el turno pasa a la IA: sin plazo
  });

  it("plazo vencido: 409 turn_expired con la versión nueva, la jugada automática guardada y sin renovar el asiento", async () => {
    const id = await newGame();
    world.clock.now = 60_000; // 60 s después de crear la partida (reloj de la "BD")
    dieValue = 6;
    const response = await send(id, roll(1), { cookie: seatFor(id) });
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("set-cookie")).toBeNull();
    const body = await response.json();
    expect(body.error.code).toBe("turn_expired");
    expect(body.currentVersion).toBe(2);
    // Con un 6 sin fichas fuera, vuelve a tirar: el plazo de la fase siguiente, desde la confirmación.
    expect(body.turnTimer).toMatchObject({ deadline: new Date(120_000).toISOString(), limitMs: 60_000 });
    const game = (await world.repository.get(id))!;
    expect(game.version).toBe(2);
    expect(game.lastAction).toEqual({ type: "roll", playerId: HUMAN_ID, value: 6 });

    // Justo antes de vencer, la siguiente se acepta como manual (200).
    world.clock.now = 119_999;
    dieValue = 3;
    expect((await send(id, roll(2), { cookie: seatFor(id) })).status).toBe(200);
  });

  it("sin asiento, de otra partida, caducado, manipulado o con otro secreto: 403 no_seat sin tocar la partida", async () => {
    const id = await newGame();
    const other = await newGame();
    const valid = signSeat(SECRET, id, nowSec());
    const [v, game, exp, sig] = valid.split(".");
    const cookies = [
      undefined,
      "otra=1",
      seatFor(other),
      seatFor(id, "x".repeat(64)),
      seatFor(id, SECRET, nowSec() - 25 * 3600), // caducado
      `${SEAT_COOKIE}=${[v, game, String(Number(exp) + 3600), sig].join(".")}`,
      `${SEAT_COOKIE}=${[v, game, exp, sig.replace(/^./, sig[0] === "A" ? "B" : "A")].join(".")}`,
      `parchis_seat=${valid}`,
    ];
    for (const cookie of cookies) {
      const response = await send(id, roll(1), { cookie });
      expect(response.status, String(cookie)).toBe(403);
      expect((await response.json()).error.code).toBe("no_seat");
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect(world.calls.claim).toBe(0);
    expect(world.rows.get(id)!.game.version).toBe(1);
  });

  it("rechaza dado, playerId u otros campos del cliente (400), sin aplicar nada", async () => {
    const id = await newGame();
    const bodies = [
      { expectedVersion: 1, action: { type: "roll", value: 6 } },
      { expectedVersion: 1, action: { type: "roll", playerId: HUMAN_ID } },
      { expectedVersion: 1, action: { type: "move", pieceIndex: 0, playerId: "ai-blue" } },
      { expectedVersion: 1, action: { type: "roll" }, playerId: HUMAN_ID },
      { expectedVersion: 1, action: { type: "roll" }, value: 6 },
      { expectedVersion: 1, action: { type: "timeout" } },
      { expectedVersion: 1, action: { type: "move", pieceIndex: 4 } },
      { expectedVersion: 1, action: { type: "move", pieceIndex: 1.5 } },
      { expectedVersion: 1, action: { type: "move" } },
      { expectedVersion: 0, action: { type: "roll" } },
      { action: { type: "roll" } },
      { expectedVersion: 1 },
      "no-json",
      "[]",
    ];
    for (const body of bodies) {
      const response = await send(id, body, { cookie: seatFor(id) });
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect((await response.json()).error.code).toBe("invalid_body");
    }
    expect(world.calls.claim).toBe(0);
  });

  it("fuera de turno: 409 not_your_turn con la versión; partida IA contra IA, igual", async () => {
    const id = await newGame(createHumanMatch("blue")); // empieza Brava
    const response = await send(id, roll(1), { cookie: seatFor(id) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "not_your_turn" }, currentVersion: 1 });
    expect(response.headers.get("set-cookie")).toBeNull();

    const ai = await newGame(createGame([...CHARACTER_IDS]));
    expect((await send(ai, roll(1), { cookie: seatFor(ai) })).status).toBe(409);
  });

  it("jugada ilegal: 422 illegal_action con el código del motor y sin renovar el asiento", async () => {
    const id = await newGame();
    const response = await send(id, { expectedVersion: 1, action: { type: "move", pieceIndex: 0 } }, { cookie: seatFor(id) });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "illegal_action" }, reason: "ROLL_FIRST", currentVersion: 1 });
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("versión antigua (reintento): 409 version_conflict con la actual; no existe: 404", async () => {
    const id = await newGame();
    expect((await send(id, roll(1), { cookie: seatFor(id) })).status).toBe(200);
    const retry = await send(id, roll(1), { cookie: seatFor(id) });
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ error: { code: "version_conflict" }, currentVersion: 2 });
    expect(retry.headers.get("set-cookie")).toBeNull();

    const missing = "00000000-0000-4000-8000-999999999999";
    expect((await send(missing, roll(1), { cookie: seatFor(missing) })).status).toBe(404);
  });

  it("dos peticiones simultáneas con la misma versión: una 200 y otra 409; una sola tirada", async () => {
    const id = await newGame();
    const responses = await Promise.all([send(id, roll(1), { cookie: seatFor(id) }), send(id, roll(1), { cookie: seatFor(id) })]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(world.calls.commit).toBe(1);
    expect(world.rows.get(id)!.game.version).toBe(2);
  });

  it("partida terminada: 409 game_finished", async () => {
    const id = await newGame({ ...createHumanMatch("pink"), status: "finished", winner: HUMAN_ID, ranking: [HUMAN_ID] });
    const response = await send(id, roll(1), { cookie: seatFor(id) });
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("game_finished");
  });

  it("sin GAME_SEAT_SECRET (o corto): 503 human_mode_unavailable sin tocar la partida", async () => {
    const id = await newGame();
    for (const secret of ["", "corto"]) {
      vi.stubEnv("GAME_SEAT_SECRET", secret);
      const response = await send(id, roll(1), { cookie: seatFor(id) });
      expect(response.status).toBe(503);
      expect((await response.json()).error.code).toBe("human_mode_unavailable");
    }
    expect(world.calls.get).toBe(0);
  });

  it("CSRF (403/415) y límite de peticiones (429) antes de cualquier otro trabajo", async () => {
    const id = await newGame();
    for (const [headers, status] of [
      [{ Origin: "https://evil.example" }, 403],
      [{ "Sec-Fetch-Site": "cross-site" }, 403],
      [{ "Content-Type": "text/plain" }, 415],
    ] as const) {
      expect((await send(id, roll(1), { cookie: seatFor(id), headers })).status).toBe(status);
    }
    expect(guardAction).not.toHaveBeenCalled();

    guardAction.mockResolvedValueOnce(Response.json({ error: { code: "rate_limited" } }, { status: 429, headers: { "Retry-After": "7" } }));
    const limited = await send(id, roll(1), { cookie: seatFor(id) });
    expect(limited.status).toBe(429);
    expect(guardAction).toHaveBeenCalledWith(expect.any(Request), id);
    expect(world.calls.get).toBe(0);
  });

  it("programa el chat solo con un 200 que tenga algo que comentar", async () => {
    const id = await newGame();
    dieValue = 3; // sin movimientos: solo tirada y cambio de turno
    expect((await send(id, roll(1), { cookie: seatFor(id) })).status).toBe(200);
    expect(scheduleDrain).not.toHaveBeenCalled();

    // Captura: con un 1, la ficha rosa del humano (casilla 39 + 1 = 40) cae en la casilla 41 (normal), donde
    // hay una ficha azul (salida 56 + 53 = 109 → 41).
    const capture = createHumanMatch("pink");
    const human = capture.players.find((p) => p.id === HUMAN_ID)!;
    const victim = capture.players.find((p) => p.color === "blue")!;
    human.pieces[0] = { state: "track", steps: 1, arrivalOrder: 1 };
    victim.pieces[0] = { state: "track", steps: 53, arrivalOrder: 2 };
    const withDie: GameState = { ...capture, dice: 1, lastDice: 1 };
    const cid = await newGame(withDie);
    const response = await send(cid, { expectedVersion: 1, action: { type: "move", pieceIndex: 0 } }, { cookie: seatFor(cid) });
    expect(response.status).toBe(200);
    const events = (await response.json()).events.map((e: { type: string }) => e.type);
    expect(events).toContain("piece_captured");
    expect(scheduleDrain).toHaveBeenCalledWith(cid);
  });

  it("error de la base de datos: 503 sin detalles y sin renovar el asiento", async () => {
    const id = await newGame();
    const { GameRepositoryError } = await import("@/lib/game/repository");
    const original = world.repository.commit;
    world.repository.commit = async () => {
      throw new GameRepositoryError("database", "Error de base de datos al guardar la acción", "08006");
    };
    const response = await send(id, roll(1), { cookie: seatFor(id) });
    world.repository.commit = original;
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error.code).toBe("storage_unavailable");
    expect(JSON.stringify(body)).not.toContain("08006");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(world.rows.get(id)!.lockToken).toBeNull();
  });
});
