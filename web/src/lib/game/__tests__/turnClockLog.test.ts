import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { logTurnClockError } = await import("../turnClockLog");
const { GameRepositoryError } = await import("../repository");

describe("logTurnClockError", () => {
  it("registra tipo y código, como mucho una vez por minuto por código, sin el mensaje técnico", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = new GameRepositoryError("database", "Could not find the function public.game_turn_clock", "PGRST202");
    logTurnClockError(missing, 1_000);
    logTurnClockError(missing, 30_000);
    logTurnClockError(new Error("x"), 30_000);
    logTurnClockError(missing, 61_000);
    expect(spy.mock.calls.map((c) => c[0])).toEqual([
      "[turn-timer] no se puede leer el plazo del turno humano (database PGRST202); no se juega por el humano",
      "[turn-timer] no se puede leer el plazo del turno humano (desconocido); no se juega por el humano",
      "[turn-timer] no se puede leer el plazo del turno humano (database PGRST202); no se juega por el humano",
    ]);
    spy.mockRestore();
  });
});
