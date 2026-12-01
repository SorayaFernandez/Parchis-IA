import { describe, expect, it } from "vitest";
import { createGame } from "@/lib/engine";
import { CHARACTER_IDS } from "../characters";
import { createHumanMatch } from "../match";
import { HUMAN_TURN_LIMIT_MS, parseTurnTimer, pgTimestampCeilMs, timerAfterCommit } from "../turnTimer";

describe("turnTimer (puro)", () => {
  it("el plazo es de 60 s", () => {
    expect(HUMAN_TURN_LIMIT_MS).toBe(60_000);
  });

  it("pgTimestampCeilMs redondea hacia arriba los microsegundos de PostgreSQL (nunca anuncia un plazo anterior)", () => {
    const base = Date.parse("2026-12-01T10:00:00.123Z");
    expect(pgTimestampCeilMs("2026-12-01T10:00:00.123+00:00")).toBe(base);
    expect(pgTimestampCeilMs("2026-12-01T10:00:00.123000+00:00")).toBe(base);
    expect(pgTimestampCeilMs("2026-12-01T10:00:00.123001+00:00")).toBe(base + 1);
    expect(pgTimestampCeilMs("2026-12-01T10:00:00.123999+00:00")).toBe(base + 1);
    expect(pgTimestampCeilMs("2026-12-01T11:00:00.123456+01:00")).toBe(base + 1);
    expect(() => pgTimestampCeilMs("no")).toThrow(RangeError);
  });

  it("timerAfterCommit: solo si la nueva versión es turno del humano, desde su updatedAt", () => {
    const human = createHumanMatch("pink");
    expect(timerAfterCommit({ state: human, updatedAt: "2026-12-01T10:00:00.5+00:00" })).toEqual({
      deadline: "2026-12-01T10:01:00.500Z",
      serverTime: "2026-12-01T10:00:00.500Z",
      limitMs: 60_000,
    });
    expect(timerAfterCommit({ state: createHumanMatch("blue"), updatedAt: "2026-12-01T10:00:00+00:00" })).toBeNull(); // empieza rosa (IA)
    expect(timerAfterCommit({ state: createGame([...CHARACTER_IDS]), updatedAt: "2026-12-01T10:00:00+00:00" })).toBeNull();
    expect(timerAfterCommit({ state: { ...human, status: "finished" }, updatedAt: "2026-12-01T10:00:00+00:00" })).toBeNull();
    expect(timerAfterCommit({ state: human, updatedAt: "" })).toBeNull();
  });

  it("parseTurnTimer acepta solo un plazo bien formado", () => {
    const timer = { deadline: "2026-12-01T10:01:00.000Z", serverTime: "2026-12-01T10:00:30.000Z", limitMs: 60_000 };
    expect(parseTurnTimer({ turnTimer: timer })).toEqual(timer);
    expect(parseTurnTimer({})).toBeNull();
    expect(parseTurnTimer(null)).toBeNull();
    expect(parseTurnTimer({ turnTimer: { ...timer, deadline: "mañana" } })).toBeNull();
    expect(parseTurnTimer({ turnTimer: { ...timer, limitMs: 0 } })).toBeNull();
    expect(parseTurnTimer({ turnTimer: { ...timer, extra: 1 } })).toBeNull();
  });
});
