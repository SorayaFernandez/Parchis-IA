// GET /api/games/[id]/seat: ¿tiene quien pregunta el asiento de esta partida? (petición del mismo origen que
// el navegador hace cuando la carga inicial no trajo la cookie SameSite=Strict, p. ej. desde un enlace externo).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const guardRead = vi.fn<(request: Request) => Promise<Response | null>>();
vi.mock("@/lib/security/guards", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/security/guards")>();
  return { ...original, guardRead: (request: Request) => guardRead(request) };
});

const { GET } = await import("../route");
const { SEAT_COOKIE, signSeat } = await import("@/lib/game/seat");

const SECRET = "k".repeat(64);
const GAME = "751bb3b5-52dc-4e00-86eb-3085d4357dad";
const OTHER = "0b6c3f6e-2f0a-4c3b-9d7e-1a2b3c4d5e6f";
const now = () => Math.floor(Date.now() / 1000);
const get = (cookie?: string, id = GAME) =>
  GET(new Request(`http://localhost/api/games/${id}/seat`, { headers: cookie ? { cookie } : {} }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  guardRead.mockReset().mockResolvedValue(null);
  vi.stubEnv("GAME_SEAT_SECRET", SECRET);
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /api/games/[id]/seat", () => {
  it("con el asiento de esta partida: { seated: true }, sin caché y sin devolver el token", async () => {
    const token = signSeat(SECRET, GAME, now());
    const response = await get(`a=1; ${SEAT_COOKIE}=${token}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("set-cookie")).toBeNull();
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ seated: true });
    expect(text).not.toContain(token);
    expect(text).not.toContain(SECRET);
  });

  it("sin cookie, de otra partida, caducada, manipulada, sin prefijo o con otro secreto: { seated: false }", async () => {
    const valid = signSeat(SECRET, GAME, now());
    const [v, g, exp, sig] = valid.split(".");
    for (const cookie of [
      undefined,
      `${SEAT_COOKIE}=${signSeat(SECRET, OTHER, now())}`,
      `${SEAT_COOKIE}=${signSeat(SECRET, GAME, now() - 25 * 3600)}`,
      `${SEAT_COOKIE}=${[v, g, String(Number(exp) + 999), sig].join(".")}`,
      `parchis_seat=${valid}`,
      `${SEAT_COOKIE}=${signSeat("x".repeat(64), GAME, now())}`,
    ]) {
      expect(await (await get(cookie)).json(), String(cookie)).toEqual({ seated: false });
    }
    // El asiento de esta partida no vale para otra.
    expect(await (await get(`${SEAT_COOKIE}=${valid}`, OTHER)).json()).toEqual({ seated: false });
  });

  it("con el modo humano sin configurar: { seated: false } (aunque la cookie fuera válida)", async () => {
    const token = signSeat(SECRET, GAME, now());
    vi.stubEnv("GAME_SEAT_SECRET", "");
    expect(await (await get(`${SEAT_COOKIE}=${token}`)).json()).toEqual({ seated: false });
  });

  it("aplica el límite de lectura", async () => {
    guardRead.mockResolvedValueOnce(Response.json({ error: { code: "rate_limited" } }, { status: 429 }));
    expect((await get()).status).toBe(429);
  });
});
