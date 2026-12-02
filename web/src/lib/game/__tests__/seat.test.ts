import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const {
  headersHaveSeat,
  SEAT_COOKIE,
  SEAT_SECRET_MIN_LENGTH,
  SEAT_TTL_SEC,
  readSeatConfig,
  readSeatCookies,
  requestHasSeat,
  seatCookie,
  signSeat,
  verifySeat,
} = await import("../seat");

const SECRET = "s".repeat(64);
const OTHER_SECRET = "t".repeat(64);
const GAME = "751bb3b5-52dc-4e00-86eb-3085d4357dad";
const OTHER_GAME = "0b6c3f6e-2f0a-4c3b-9d7e-1a2b3c4d5e6f";
const NOW = 1_800_000_000;

describe("readSeatConfig", () => {
  it("activa el asiento con un secreto de al menos 32 caracteres", () => {
    expect(readSeatConfig({ GAME_SEAT_SECRET: SECRET })).toEqual({ enabled: true, secret: SECRET });
    expect(readSeatConfig({ GAME_SEAT_SECRET: ` ${"a".repeat(SEAT_SECRET_MIN_LENGTH)} ` })).toEqual({
      enabled: true,
      secret: "a".repeat(SEAT_SECRET_MIN_LENGTH),
    });
  });

  it("sin secreto, corto o con una variable pública, queda desactivado sin mostrar el valor", () => {
    expect(readSeatConfig({})).toEqual({ enabled: false, reason: "missing_secret" });
    expect(readSeatConfig({ GAME_SEAT_SECRET: "   " })).toEqual({ enabled: false, reason: "missing_secret" });
    expect(readSeatConfig({ GAME_SEAT_SECRET: "corto" })).toEqual({ enabled: false, reason: "short_secret" });
    const pub = readSeatConfig({ GAME_SEAT_SECRET: SECRET, NEXT_PUBLIC_GAME_SEAT_SECRET: SECRET });
    expect(pub).toEqual({ enabled: false, reason: "public_secret" });
    for (const result of [readSeatConfig({ GAME_SEAT_SECRET: "corto" }), pub]) {
      expect(JSON.stringify(result)).not.toContain("corto");
      expect(JSON.stringify(result)).not.toContain(SECRET);
    }
  });
});

describe("signSeat / verifySeat", () => {
  const token = signSeat(SECRET, GAME, NOW);

  it("firma un token v1 con la partida y la caducidad, y lo verifica para esa partida", () => {
    expect(token).toMatch(new RegExp(`^v1\\.${GAME}\\.${NOW + SEAT_TTL_SEC}\\.[A-Za-z0-9_-]{43}$`));
    expect(verifySeat(SECRET, token, GAME, NOW)).toBe(true);
    expect(verifySeat(SECRET, token, GAME.toUpperCase(), NOW)).toBe(true);
    expect(verifySeat(SECRET, token, GAME, NOW + SEAT_TTL_SEC - 1)).toBe(true);
  });

  it("rechaza el token de otra partida, con otro secreto o caducado", () => {
    expect(verifySeat(SECRET, token, OTHER_GAME, NOW)).toBe(false);
    expect(verifySeat(OTHER_SECRET, token, GAME, NOW)).toBe(false);
    expect(verifySeat(SECRET, token, GAME, NOW + SEAT_TTL_SEC)).toBe(false);
    expect(verifySeat(SECRET, token, GAME, NOW + 10 * SEAT_TTL_SEC)).toBe(false);
  });

  it("rechaza un token manipulado: partida, caducidad o firma cambiadas", () => {
    const [v, game, exp, sig] = token.split(".");
    const swapped = (i: number) => sig.slice(0, i) + (sig[i] === "A" ? "B" : "A") + sig.slice(i + 1);
    const forged = [
      [v, OTHER_GAME, exp, sig], // firma de otra partida
      [v, game, String(Number(exp) + 3600), sig], // alargar la caducidad
      [v, game, String(Number(exp) - 1), sig],
      [v, game, exp, swapped(0)],
      [v, game, exp, swapped(20)],
      ["v2", game, exp, sig],
    ].map((parts) => parts.join("."));
    for (const t of forged) {
      expect(verifySeat(SECRET, t, GAME, NOW), t).toBe(false);
      expect(verifySeat(SECRET, t, OTHER_GAME, NOW), t).toBe(false);
    }
  });

  it("rechaza un token válido cuya caducidad excede la vida del asiento (firmado en el futuro)", () => {
    const future = signSeat(SECRET, GAME, NOW + 3600);
    expect(verifySeat(SECRET, future, GAME, NOW)).toBe(false);
    // Un pequeño desfase de reloj entre instancias se acepta.
    expect(verifySeat(SECRET, signSeat(SECRET, GAME, NOW + 30), GAME, NOW)).toBe(true);
  });

  it("rechaza formatos rotos sin lanzar", () => {
    for (const t of [null, undefined, "", "v1", "v1...", `${token}.x`, ` ${token}`, `${token} `, token.replace("v1", "V1"), "x".repeat(500), `v1.${GAME}.0.${"A".repeat(43)}`, `v1.not-a-uuid.${NOW}.${"A".repeat(43)}`]) {
      expect(verifySeat(SECRET, t, GAME, NOW)).toBe(false);
    }
  });

  it("solo firma ids de partida válidos", () => {
    expect(() => signSeat(SECRET, "no-es-uuid", NOW)).toThrow(RangeError);
  });

  it("la firma depende del secreto, la partida y la caducidad", () => {
    expect(signSeat(OTHER_SECRET, GAME, NOW)).not.toBe(token);
    expect(signSeat(SECRET, OTHER_GAME, NOW).split(".")[3]).not.toBe(token.split(".")[3]);
    expect(signSeat(SECRET, GAME, NOW + 1).split(".")[3]).not.toBe(token.split(".")[3]);
  });
});

describe("cookie", () => {
  it("es HttpOnly, Secure, SameSite=Strict, Path=/ y de 24 h, con prefijo __Host-", () => {
    const header = seatCookie("v1.x.1.y");
    expect(SEAT_COOKIE).toBe("__Host-parchis_seat");
    expect(header).toBe("__Host-parchis_seat=v1.x.1.y; Path=/; Max-Age=86400; HttpOnly; Secure; SameSite=Strict");
    expect(header).not.toMatch(/Domain=/i);
  });

  it("lee la cookie entre otras y reconoce el asiento de la petición", () => {
    const token = signSeat(SECRET, GAME, NOW);
    expect(readSeatCookies(null)).toEqual([]);
    expect(readSeatCookies("a=1; b=2")).toEqual([]);
    expect(readSeatCookies(`a=1; ${SEAT_COOKIE}=${token}; b=2`)).toEqual([token]);
    expect(readSeatCookies(`x${SEAT_COOKIE}=${token}`)).toEqual([]);

    const request = (cookie?: string) => new Request("http://localhost/x", { headers: cookie ? { cookie } : {} });
    expect(requestHasSeat(request(`a=1; ${SEAT_COOKIE}=${token}`), SECRET, GAME, NOW)).toBe(true);
    expect(requestHasSeat(request(`${SEAT_COOKIE}=${token}`), SECRET, OTHER_GAME, NOW)).toBe(false);
    expect(requestHasSeat(request(`parchis_seat=${token}`), SECRET, GAME, NOW)).toBe(false); // sin el prefijo
    expect(requestHasSeat(request(), SECRET, GAME, NOW)).toBe(false);
  });
});

describe("web/.env.example", () => {
  it("documenta GAME_SEAT_SECRET comentada y con un valor ficticio que no activa el modo humano", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const template = readFileSync(fileURLToPath(new URL("../../../../.env.example", import.meta.url)), "utf8");
    const line = template.split("\n").find((l) => l.includes("GAME_SEAT_SECRET="))!;
    expect(line.startsWith("# ")).toBe(true);
    expect(template).not.toMatch(/^GAME_SEAT_SECRET=/m);
    expect(template).not.toMatch(/^NEXT_PUBLIC_GAME_SEAT_SECRET=/m);
    const value = line.split("=")[1];
    expect(readSeatConfig({ GAME_SEAT_SECRET: value })).toEqual({ enabled: false, reason: "short_secret" });
  });
});

describe("headersHaveSeat (carga de /partida/[id] en el servidor)", () => {
  it("reconoce solo el asiento de esa partida y con el modo humano configurado", () => {
    const token = signSeat(SECRET, GAME, NOW);
    const headers = (cookie?: string) => new Headers(cookie ? { cookie } : {});
    expect(headersHaveSeat(headers(`${SEAT_COOKIE}=${token}`), GAME, { GAME_SEAT_SECRET: SECRET }, NOW)).toBe(true);
    expect(headersHaveSeat(headers(`${SEAT_COOKIE}=${token}`), OTHER_GAME, { GAME_SEAT_SECRET: SECRET }, NOW)).toBe(false);
    expect(headersHaveSeat(headers(), GAME, { GAME_SEAT_SECRET: SECRET }, NOW)).toBe(false);
    // Navegación desde otro sitio: con SameSite=Strict la carga no trae la cookie → sin asiento (lo resuelve /seat).
    expect(headersHaveSeat(headers("otra=1"), GAME, { GAME_SEAT_SECRET: SECRET }, NOW)).toBe(false);
    expect(headersHaveSeat(headers(`${SEAT_COOKIE}=${token}`), GAME, {}, NOW)).toBe(false);
    expect(headersHaveSeat(headers(`${SEAT_COOKIE}=${token}`), GAME, { GAME_SEAT_SECRET: SECRET }, NOW + SEAT_TTL_SEC)).toBe(false);
  });
});
