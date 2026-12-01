import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COLORS, createGame } from "@/lib/engine";
import { CHARACTER_IDS } from "@/lib/game/characters";

vi.mock("server-only", () => ({}));

// El repositorio real se sustituye por uno falso: aquí se prueba solo el endpoint.
const create = vi.fn();
vi.mock("@/lib/game/repository", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/game/repository")>();
  return { ...original, getGamesRepository: () => ({ create, get: vi.fn() }) };
});

// La bienvenida del modo humano se guarda con su propio módulo (aquí, un espía).
const insertWelcome = vi.fn();
vi.mock("@/lib/chat/welcomeStore", () => ({ getWelcomeWriter: () => ({ insert: (...args: unknown[]) => insertWelcome(...args) }) }));

// El registro real escribe como mucho una vez por minuto por tipo: aquí se espía cada llamada.
const logChatError = vi.fn();
vi.mock("@/lib/chat/log", () => ({ logChatError: (...args: unknown[]) => logChatError(...args) }));

const { POST } = await import("../route");
const { GameRepositoryError } = await import("@/lib/game/repository");
const { SupabaseEnvError } = await import("@/lib/supabase/env");
const { createHumanMatch } = await import("@/lib/game/match");
const { SEAT_COOKIE, verifySeat } = await import("@/lib/game/seat");

const ID = "0b6c3f6e-2f0a-4c3b-9d7e-1a2b3c4d5e6f";
const post = (body?: string) => POST(new Request("http://localhost/api/games", { method: "POST", body, headers: { "Content-Type": "application/json" } }));

describe("POST /api/games", () => {
  beforeEach(() => {
    create.mockReset();
    insertWelcome.mockReset().mockResolvedValue(undefined);
    logChatError.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("modo humano: un personaje que juega saluda una sola vez, al crear la partida", async () => {
    vi.stubEnv("GAME_SEAT_SECRET", "s".repeat(64));
    try {
      create.mockImplementation(async (state) => ({ id: ID, version: 1, state }));
      for (const color of COLORS) {
        insertWelcome.mockClear();
        const response = await post(JSON.stringify({ mode: "human", color }));
        expect(response.status).toBe(201);
        expect(insertWelcome).toHaveBeenCalledTimes(1);
        const [gameId, message] = insertWelcome.mock.calls[0];
        expect(gameId).toBe(ID);
        const rivals = createHumanMatch(color).players.map((p) => p.id).filter((id) => id !== "human");
        expect(rivals).toContain(message.character_id);
        expect(message).toMatchObject({ version: 1, seq: 0, trigger: "ambient", source: "local" });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("IA contra IA: uno de los cuatro saluda una sola vez al crear la partida (versión 1), con cuerpo vacío o {}", async () => {
    create.mockImplementation(async (state) => ({ id: ID, version: 1, state }));
    const speakers = new Set<string>();
    for (let i = 0; i < 60; i++) {
      insertWelcome.mockClear();
      const response = await post(i % 2 ? "{}" : undefined);
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ id: ID, version: 1 }); // la respuesta no cambia
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(insertWelcome).toHaveBeenCalledTimes(1);
      const [gameId, message] = insertWelcome.mock.calls[0];
      expect(gameId).toBe(ID);
      expect(CHARACTER_IDS).toContain(message.character_id);
      expect(message).toMatchObject({ version: 1, seq: 0, trigger: "ambient", reply_to_seq: null, source: "local" });
      speakers.add(message.character_id);
    }
    expect(speakers.size).toBe(4); // con el azar del servidor, salen los cuatro
    expect(create).toHaveBeenCalledWith(createGame([...CHARACTER_IDS])); // la partida, como siempre
  });

  it("IA contra IA: si falla guardar la bienvenida, la partida se crea igual (201) y se registra", async () => {
    create.mockImplementation(async (state) => ({ id: ID, version: 1, state }));
    insertWelcome.mockRejectedValue(new Error("BD caída"));
    const response = await post("{}");
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: ID, version: 1 });
    expect(logChatError).toHaveBeenCalledWith("bienvenida", expect.any(Error));
  });

  it("si falla crear la partida, no se intenta la bienvenida", async () => {
    create.mockRejectedValue(new GameRepositoryError("database", "Error de base de datos al crear la partida", "42501"));
    expect((await post("{}")).status).toBe(503);
    expect(insertWelcome).not.toHaveBeenCalled();
  });

  it("modo humano: si falla guardar la bienvenida, la partida se crea igual (201 con asiento) y se registra", async () => {
    vi.stubEnv("GAME_SEAT_SECRET", "s".repeat(64));
    try {
      create.mockImplementation(async (state) => ({ id: ID, version: 1, state }));
      insertWelcome.mockRejectedValue(new Error("BD caída"));
      const response = await post(JSON.stringify({ mode: "human", color: "green" }));
      expect(response.status).toBe(201);
      expect(response.headers.get("set-cookie")).toContain("__Host-parchis_seat=");
      expect(logChatError).toHaveBeenCalledWith("bienvenida", expect.any(Error));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("CSRF: acepta la propia aplicación; 403 con un origen externo o cross-site y 415 sin JSON, sin crear nada", async () => {
    create.mockImplementation(async (state) => ({ id: ID, version: 1, state }));
    const send = (headers: Record<string, string>, body = "{}") =>
      POST(new Request("http://localhost/api/games", { method: "POST", body, headers }));
    const own = await send({ "Content-Type": "application/json", Origin: "http://localhost", "Sec-Fetch-Site": "same-origin" });
    expect(own.status).toBe(201);
    expect(create).toHaveBeenCalledTimes(1);
    create.mockClear();
    const cases: [Record<string, string>, number, string][] = [
      [{ "Content-Type": "application/json", Origin: "https://evil.example" }, 403, "forbidden_origin"],
      [{ "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" }, 403, "forbidden_origin"],
      [{ "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" }, 403, "forbidden_origin"],
      [{ "Content-Type": "text/plain", Origin: "http://localhost" }, 415, "unsupported_media_type"],
      [{}, 415, "unsupported_media_type"], // un cuerpo de texto sin tipo llega como text/plain
    ];
    for (const [headers, status, code] of cases) {
      const response = await send(headers);
      expect(response.status, JSON.stringify(headers)).toBe(status);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect((await response.json()).error.code).toBe(code);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("crea la partida con los cuatro personajes y devuelve 201 { id, version }", async () => {
    create.mockImplementation(async (state) => ({ id: ID, version: 1, state }));
    const response = await post();
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ id: ID, version: 1 });
    expect(create).toHaveBeenCalledWith(createGame([...CHARACTER_IDS]));
  });

  it("acepta {} como cuerpo", async () => {
    create.mockResolvedValue({ id: ID, version: 1 });
    expect((await post("{}")).status).toBe(201);
  });

  it("rechaza parámetros o cuerpos que no son JSON (400) sin crear nada", async () => {
    for (const body of ['{"players":["x"]}', "no-json", "[]"]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("invalid_body");
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("error de base de datos: 503 con mensaje genérico", async () => {
    create.mockRejectedValue(new GameRepositoryError("database", "Error de base de datos al crear la partida", "42501"));
    const response = await post();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error.code).toBe("storage_unavailable");
    expect(JSON.stringify(body)).not.toContain("42501");
  });

  it("configuración incorrecta: 500 sin detalles", async () => {
    create.mockRejectedValue(new SupabaseEnvError("SUPABASE_SECRET_KEY: falta"));
    const response = await post();
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.code).toBe("server_misconfigured");
    expect(JSON.stringify(body)).not.toContain("SUPABASE_SECRET_KEY");
  });

  it("partida IA contra IA: sin cambios y sin cookie de asiento (con y sin GAME_SEAT_SECRET)", async () => {
    create.mockImplementation(async (state) => ({ id: ID, version: 1, state }));
    for (const secret of [undefined, "k".repeat(64)]) {
      if (secret) vi.stubEnv("GAME_SEAT_SECRET", secret);
      for (const body of [undefined, "{}", " { } "]) {
        const response = await post(body);
        expect(response.status).toBe(201);
        expect(await response.json()).toEqual({ id: ID, version: 1 });
        expect(response.headers.get("set-cookie")).toBeNull();
      }
    }
    for (const [state] of create.mock.calls) expect(state).toEqual(createGame([...CHARACTER_IDS]));
    vi.unstubAllEnvs();
  });
});

describe("POST /api/games (modo humano)", () => {
  const SECRET = "k".repeat(64);
  beforeEach(() => {
    create.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("GAME_SEAT_SECRET", SECRET);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(COLORS)("con %s: crea la partida del humano con ese color y emite el asiento de esa partida", async (color) => {
    create.mockImplementation(async (state) => ({ id: ID, version: 1, state }));
    const response = await post(JSON.stringify({ mode: "human", color }));
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ id: ID, version: 1 });
    expect(create).toHaveBeenCalledWith(createHumanMatch(color));

    const cookie = response.headers.get("set-cookie")!;
    const [pair, ...attributes] = cookie.split("; ");
    expect(pair.startsWith(`${SEAT_COOKIE}=`)).toBe(true);
    expect(attributes).toEqual(["Path=/", "Max-Age=86400", "HttpOnly", "Secure", "SameSite=Strict"]);
    const token = pair.slice(SEAT_COOKIE.length + 1);
    expect(verifySeat(SECRET, token, ID, Math.floor(Date.now() / 1000))).toBe(true);
    expect(verifySeat(SECRET, token, "751bb3b5-52dc-4e00-86eb-3085d4357dad", Math.floor(Date.now() / 1000))).toBe(false);
  });

  it("rechaza colores no válidos, otros modos y campos de más (400) sin crear nada", async () => {
    const bodies = [
      { mode: "human" },
      { mode: "human", color: "red" },
      { mode: "human", color: "Pink" },
      { mode: "human", color: "pink", playerId: "x" },
      { mode: "human", color: "pink", name: "Ana" },
      { mode: "ai" },
      { color: "pink" },
      { mode: "HUMAN", color: "pink" },
    ];
    for (const body of bodies) {
      const response = await post(JSON.stringify(body));
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect((await response.json()).error.code).toBe("invalid_body");
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("sin GAME_SEAT_SECRET válido (falta, corto o público): 503 human_mode_unavailable sin crear nada", async () => {
    for (const env of [{ GAME_SEAT_SECRET: "" }, { GAME_SEAT_SECRET: "corto" }, { NEXT_PUBLIC_GAME_SEAT_SECRET: SECRET }]) {
      vi.unstubAllEnvs();
      vi.stubEnv("GAME_SEAT_SECRET", SECRET);
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const response = await post(JSON.stringify({ mode: "human", color: "green" }));
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body.error.code).toBe("human_mode_unavailable");
      expect(JSON.stringify(body)).not.toContain(SECRET);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("si falla la base de datos no emite asiento", async () => {
    create.mockRejectedValue(new GameRepositoryError("database", "Error de base de datos al crear la partida", "42501"));
    const response = await post(JSON.stringify({ mode: "human", color: "blue" }));
    expect(response.status).toBe(503);
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});
