// Plazo de 60 s del turno humano en el servidor (`advanceGame`), sobre el repositorio en memoria: reproduce
// `games_guard` (versión, token, reserva de 20 s; `updated_at` solo cambia al confirmar) y `game_turn_clock`
// (vencimiento desde `updated_at`, comparado con el reloj de la "BD").

import { describe, expect, it, vi } from "vitest";
import { applyAction, createGame, getAvailableMoves, type GameState, type PieceState } from "@/lib/engine";
import { advanceGame, type AdvanceDeps, type AdvanceResult } from "../advance";
import { decideAction } from "../ai";
import { CHARACTER_IDS } from "../characters";
import { humanAct, type HumanIntent } from "../humanAction";
import { HUMAN_ID, createHumanMatch, humanMovablePieces, isHumanTurn } from "../match";
import type { MoveSelector } from "../moveSelector/gateway";
import type { MoveQuota } from "../moveSelector/quota";
import { HUMAN_TURN_LIMIT_MS, timerAfterCommit } from "../turnTimer";
import { LEASE_MS, createMemoryRepository } from "./memoryRepository";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

let tokens = 0;
const newToken = () => `token-${++tokens}`;

type World = Awaited<ReturnType<typeof setup>>;

/** Partida guardada (v1) en el instante T0 del reloj de la "BD". */
async function setup(state: GameState = createHumanMatch("pink")) {
  const world = createMemoryRepository({ now: T0 });
  const game = await world.repository.create(state);
  return { ...world, id: game.id };
}

/** Coloca una ficha (sin reglas: solo para preparar situaciones). */
function put(state: GameState, playerId: string, pieceIndex: number, steps: number, kind: PieceState = "track"): GameState {
  const next = structuredClone(state);
  const piece = next.players.find((p) => p.id === playerId)!.pieces[pieceIndex];
  piece.state = kind;
  piece.steps = steps;
  return next;
}

/** Humano (rosa) con dos fichas en el recorrido: con un 3, dos jugadas legales distintas. */
const twoOnTrack = () => put(put(createHumanMatch("pink"), HUMAN_ID, 0, 5), HUMAN_ID, 1, 20);

const advance = (world: World, version: number, extra: Partial<AdvanceDeps> = {}) =>
  advanceGame(world.id, version, { repository: world.repository, rollDie: () => 3, newToken, ...extra });

const act = (world: World, version: number, intent: HumanIntent, die = () => 3) =>
  humanAct(world.id, version, intent, { repository: world.repository, rollDie: die, newToken });

const at = (world: World, ms: number) => {
  world.clock.now = ms;
};

function advanced(result: AdvanceResult) {
  expect(result.kind).toBe("advanced");
  if (result.kind !== "advanced") throw new Error(result.kind);
  return result;
}

/** Selector LLM y cupo espía: nunca deben usarse para jugar por el humano. */
function llmSpies() {
  const select = vi.fn<MoveSelector["select"]>(async () => ({ ok: false, error: new Error("no") as never }));
  const tryConsume = vi.fn<MoveQuota["tryConsume"]>(async () => ({ kind: "allowed", count: 1 }) as never);
  return { select, tryConsume, deps: { moveSelector: { select, isAvailable: () => true }, moveQuota: { tryConsume } } };
}

describe("plazo de tirar", () => {
  it("si el humano no tira, a los 60 s exactos el servidor tira con su dado; antes, nunca", async () => {
    const world = await setup();
    const die = vi.fn(() => 4);

    at(world, T0 + HUMAN_TURN_LIMIT_MS - 1);
    expect(await advance(world, 1, { rollDie: die })).toEqual({
      kind: "awaiting_human",
      version: 1,
      timer: { deadline: iso(T0 + 60_000), serverTime: iso(T0 + 59_999), limitMs: 60_000 },
    });
    // Sin vencer: ni reserva, ni dado, ni cambios.
    expect(world.calls.claim).toBe(0);
    expect(die).not.toHaveBeenCalled();
    expect((await world.repository.get(world.id))!.version).toBe(1);

    at(world, T0 + HUMAN_TURN_LIMIT_MS);
    const result = advanced(await advance(world, 1, { rollDie: die }));
    expect(die).toHaveBeenCalledTimes(1);
    expect(result.action).toEqual({ type: "roll", playerId: HUMAN_ID, value: 4 });
    expect(result.game.version).toBe(2);
    // El reloj se ha consultado antes de reservar y otra vez con la reserva tomada.
    expect(world.calls.turnClock).toBe(3);
  });

  it("un 6 sin poder mover: vuelve a tirar y el plazo empieza de nuevo desde esa confirmación", async () => {
    const world = await setup(); // todas en casa: un 6 no saca ficha
    at(world, T0 + 60_000);
    const first = advanced(await advance(world, 1, { rollDie: () => 6 }));
    expect(first.events.map((e) => e.type)).toEqual(["dice_rolled", "no_moves", "roll_again"]);
    expect(isHumanTurn(first.game.state)).toBe(true);
    expect(first.game.updatedAt).toBe(iso(T0 + 60_000));

    at(world, T0 + 119_999);
    expect(await advance(world, 2)).toMatchObject({ kind: "awaiting_human", timer: { deadline: iso(T0 + 120_000) } });
    at(world, T0 + 120_000);
    expect(advanced(await advance(world, 2, { rollDie: () => 2 })).action).toEqual({ type: "roll", playerId: HUMAN_ID, value: 2 });
  });

  it("tercer 6 automático: el motor aplica su castigo y pasa el turno, igual que con una tirada manual", async () => {
    const state = put(createHumanMatch("pink"), HUMAN_ID, 0, 10);
    state.sixesInTurn = 2;
    state.lastMovedPiece = { playerId: HUMAN_ID, pieceIndex: 0 };
    const world = await setup(state);
    at(world, T0 + 60_000);
    const result = advanced(await advance(world, 1, { rollDie: () => 6 }));
    const expected = applyAction(state, { type: "roll", playerId: HUMAN_ID, value: 6 });
    expect(expected.ok && expected.state).toEqual(result.game.state);
    expect(result.events.map((e) => e.type)).toContain("third_six_penalty");
    expect(isHumanTurn(result.game.state)).toBe(false);
  });

  it("sin jugadas tras la tirada automática: el motor pasa el turno (no_moves)", async () => {
    const world = await setup();
    at(world, T0 + 60_000);
    const result = advanced(await advance(world, 1, { rollDie: () => 3 }));
    expect(result.events.map((e) => e.type)).toEqual(["dice_rolled", "no_moves", "turn_changed"]);
    expect(result.game.state.turn).not.toBe(HUMAN_ID);
  });
});

describe("plazo de mover", () => {
  it("al tirar el humano, el plazo de mover empieza de nuevo con 60 s desde la confirmación de la tirada", async () => {
    const world = await setup(twoOnTrack());
    at(world, T0 + 30_000);
    const rolled = advanced(await act(world, 1, { type: "roll" }, () => 3));
    expect(rolled.game.updatedAt).toBe(iso(T0 + 30_000));
    expect(timerAfterCommit(rolled.game)).toEqual({ deadline: iso(T0 + 90_000), serverTime: iso(T0 + 30_000), limitMs: 60_000 });

    // El plazo anterior (T0 + 60 s) ya no cuenta.
    at(world, T0 + 60_000);
    expect(await advance(world, 2)).toMatchObject({ kind: "awaiting_human", timer: { deadline: iso(T0 + 90_000) } });
    at(world, T0 + 89_999);
    expect(await advance(world, 2)).toMatchObject({ kind: "awaiting_human", version: 2 });
    expect(world.calls.claim).toBe(1); // solo la tirada del humano
  });

  it("si no mueve, al vencer el servidor hace la jugada legal de la estrategia local", async () => {
    const world = await setup(twoOnTrack());
    const rolled = advanced(await act(world, 1, { type: "roll" }, () => 3));
    const before = rolled.game.state;
    expect(humanMovablePieces(before).length).toBeGreaterThanOrEqual(2);

    at(world, T0 + 60_000);
    const moved = advanced(await advance(world, 2));
    expect(moved.action).toEqual(decideAction(before, () => 1)); // estrategia local (perfil neutro)
    expect(moved.action.type).toBe("move");
    expect(getAvailableMoves(before)).toContain((moved.action as { pieceIndex: number }).pieceIndex);
    const expected = applyAction(before, moved.action);
    expect(expected.ok && expected.state).toEqual(moved.game.state);
  });

  it("con un bonus pendiente, al vencer mueve usando el bonus (no tira)", async () => {
    const state = twoOnTrack();
    state.pendingBonus = { playerId: HUMAN_ID, amount: 10, reason: "goal", fromSix: false } as GameState["pendingBonus"];
    const world = await setup(state);
    const die = vi.fn(() => 6);
    at(world, T0 + 60_000);
    const result = advanced(await advance(world, 1, { rollDie: die }));
    expect(die).not.toHaveBeenCalled();
    expect(result.action.type).toBe("move");
    expect(result.game.state.pendingBonus).toBeNull();
  });

  it("estado anómalo con dado y sin jugadas: al vencer, `timeout` del motor (pasa el turno)", async () => {
    const state = createHumanMatch("pink");
    state.dice = 3;
    const world = await setup(state);
    at(world, T0 + 60_000);
    const result = advanced(await advance(world, 1));
    expect(result.action).toEqual({ type: "timeout" });
    expect(result.game.state.turn).not.toBe(HUMAN_ID);
  });
});

describe("el plazo no se reinicia", () => {
  it("recargar, abrir otra pestaña, una jugada rechazada o una reserva liberada no cambian el vencimiento", async () => {
    const world = await setup(twoOnTrack());
    const deadlines: unknown[] = [];
    for (const t of [1_000, 20_000, 45_000]) {
      at(world, T0 + t);
      // Cada pestaña (o recarga) lee la partida y pide el avance: el plazo es siempre el mismo.
      expect((await world.repository.get(world.id))!.updatedAt).toBe(iso(T0));
      const r = await advance(world, 1);
      deadlines.push(r.kind === "awaiting_human" && r.timer?.deadline);
    }
    expect(new Set(deadlines)).toEqual(new Set([iso(T0 + 60_000)]));

    // Una jugada rechazada por el motor no reserva ni cambia nada.
    expect(await act(world, 1, { type: "move", pieceIndex: 0 })).toMatchObject({ kind: "illegal_action" });
    // Otro proceso reserva y libera (p. ej., una petición que falla): `updated_at` se conserva.
    expect(await world.repository.claim(world.id, 1, "otro")).not.toBeNull();
    await world.repository.release(world.id, "otro");
    expect((await world.repository.get(world.id))!.updatedAt).toBe(iso(T0));

    at(world, T0 + 59_999);
    expect(await advance(world, 1)).toMatchObject({ kind: "awaiting_human", timer: { deadline: iso(T0 + 60_000) } });
    at(world, T0 + 60_000);
    expect(advanced(await advance(world, 1)).action.type).toBe("roll");
  });
});

describe("exclusión mutua entre la acción manual y la automática", () => {
  it("tirada manual y automática a la vez al vencer: una sola confirmación, y es la automática", async () => {
    for (let i = 0; i < 20; i++) {
      const world = await setup();
      at(world, T0 + 60_000);
      const results = await Promise.all([
        act(world, 1, { type: "roll" }, () => 6),
        advance(world, 1, { rollDie: () => 2 }),
        advance(world, 1, { rollDie: () => 2 }),
        act(world, 1, { type: "roll" }, () => 6),
      ]);
      const confirmed = results.filter((r) => r.kind === "advanced" || r.kind === "turn_expired");
      expect(confirmed).toHaveLength(1);
      for (const r of results.filter((r) => r.kind !== "advanced" && r.kind !== "turn_expired")) expect(["turn_in_progress", "version_conflict"]).toContain(r.kind);
      const game = (await world.repository.get(world.id))!;
      expect(game.version).toBe(2);
      expect(world.calls.commit).toBe(1);
      // Gane quien gane la reserva, lo confirmado es la jugada automática con el dado del servidor de esa petición.
      expect(game.lastAction).toEqual({ type: "roll", playerId: HUMAN_ID, value: confirmed[0].kind === "advanced" ? 2 : 6 });
    }
  });

  it("movimiento manual y automático a la vez al vencer: un solo movimiento, el de la estrategia local", async () => {
    for (const order of ["manual-primero", "auto-primero"]) {
      const world = await setup(twoOnTrack());
      const before = advanced(await act(world, 1, { type: "roll" }, () => 3)).game.state;
      const local = decideAction(before, () => 1);
      const other = humanMovablePieces(before).find((p) => p !== (local as { pieceIndex: number }).pieceIndex)!;
      at(world, T0 + 60_000);
      const manual = () => act(world, 2, { type: "move", pieceIndex: other });
      const auto = () => advance(world, 2);
      const results = await Promise.all(order === "manual-primero" ? [manual(), auto()] : [auto(), manual()]);
      expect(results.filter((r) => r.kind === "advanced" || r.kind === "turn_expired"), order).toHaveLength(1);
      const game = (await world.repository.get(world.id))!;
      expect(game.version).toBe(3);
      expect(game.lastAction, order).toEqual(local);
      expect(game.lastEvents.filter((e) => e.type === "piece_moved")).toHaveLength(1);
    }
  });

  it("después de la automática, la manual con la misma versión recibe version_conflict (no se repite)", async () => {
    const world = await setup();
    at(world, T0 + 60_000);
    advanced(await advance(world, 1));
    expect(await act(world, 1, { type: "roll" })).toEqual({ kind: "version_conflict", currentVersion: 2 });
    expect(await advance(world, 1)).toEqual({ kind: "version_conflict", currentVersion: 2 });
  });

  it("antes de vencer, la manual siempre gana: el avance no reserva", async () => {
    const world = await setup();
    at(world, T0 + 10_000);
    const [manual, auto] = await Promise.all([act(world, 1, { type: "roll" }), advance(world, 1)]);
    expect(manual.kind).toBe("advanced");
    expect(["awaiting_human", "version_conflict"]).toContain(auto.kind);
    expect(world.calls.claim).toBe(1);
  });
});

describe("acciones manuales y vencimiento", () => {
  it("con el plazo vigente (59 999 ms) se aplica la acción manual tal cual", async () => {
    const world = await setup(twoOnTrack());
    const before = advanced(await act(world, 1, { type: "roll" }, () => 3)).game.state;
    const local = decideAction(before, () => 1) as { pieceIndex: number };
    const other = humanMovablePieces(before).find((p) => p !== local.pieceIndex)!;
    at(world, T0 + 59_999);
    const moved = advanced(await act(world, 2, { type: "move", pieceIndex: other }));
    expect(moved.action).toEqual({ type: "move", playerId: HUMAN_ID, pieceIndex: other });
  });

  it("vencido (60 000 ms): rechaza la manual y confirma la automática en su lugar (turn_expired)", async () => {
    const world = await setup(twoOnTrack());
    const before = advanced(await act(world, 1, { type: "roll" }, () => 3)).game.state;
    const local = decideAction(before, () => 1);
    const other = humanMovablePieces(before).find((p) => p !== (local as { pieceIndex: number }).pieceIndex)!;
    at(world, T0 + 60_000);
    const result = await act(world, 2, { type: "move", pieceIndex: other });
    expect(result.kind).toBe("turn_expired");
    if (result.kind !== "turn_expired") throw new Error(result.kind);
    expect(result.action).toEqual(local);
    expect(result.game.version).toBe(3);
    const expected = applyAction(before, local);
    expect(expected.ok && expected.state).toEqual(result.game.state);
    // La /advance que llega después ya no encuentra nada que hacer en esa versión.
    expect(await advance(world, 2)).toEqual({ kind: "version_conflict", currentVersion: 3 });
  });

  it("tirada manual tardía: el servidor tira con su dado (no el de la petición manual) y la rechaza", async () => {
    const world = await setup();
    const die = vi.fn(() => 4);
    at(world, T0 + 5 * 60_000);
    const result = await act(world, 1, { type: "roll" }, die);
    expect(result).toMatchObject({ kind: "turn_expired", action: { type: "roll", playerId: HUMAN_ID, value: 4 } });
    expect(die).toHaveBeenCalledTimes(1);
  });

  it("una acción ilegal con el plazo vencido no se rechaza como ilegal: el servidor juega por el humano", async () => {
    const world = await setup();
    at(world, T0 + 60_000);
    expect(await act(world, 1, { type: "move", pieceIndex: 0 })).toMatchObject({ kind: "turn_expired", action: { type: "roll" } });
    // Antes de vencer, la misma acción es ilegal y no reserva.
    const fresh = await setup();
    at(fresh, T0 + 1_000);
    expect(await act(fresh, 1, { type: "move", pieceIndex: 0 })).toMatchObject({ kind: "illegal_action", reason: "ROLL_FIRST" });
    expect(fresh.calls.claim).toBe(0);
  });

  it("decide la hora con la reserva tomada: vigente al leer pero vencida al reservar → automática", async () => {
    const world = await setup();
    const original = world.repository.turnClock;
    let n = 0;
    world.repository.turnClock = async (...args) => {
      const clock = await original(...args);
      if (++n === 1) world.clock.now = T0 + 60_000; // vence entre la lectura y la reserva
      return clock;
    };
    at(world, T0 + 59_999);
    expect(await act(world, 1, { type: "roll" }, () => 5)).toMatchObject({ kind: "turn_expired", action: { type: "roll", value: 5 } });
  });

  it("sin el reloj de PostgreSQL (función sin aplicar), la acción manual se procesa como antes", async () => {
    const world = await setup();
    world.failures.turnClock = true;
    const onTurnClockError = vi.fn();
    at(world, T0 + 10 * 60_000);
    const result = await humanAct(world.id, 1, { type: "roll" }, { repository: world.repository, rollDie: () => 3, newToken, onTurnClockError });
    expect(result).toMatchObject({ kind: "advanced", action: { type: "roll", value: 3 } });
    expect(onTurnClockError).toHaveBeenCalled();
  });

  it("si no es su turno, not_your_turn sin consultar el reloj", async () => {
    const world = await setup(createHumanMatch("blue")); // empieza rosa (IA)
    at(world, T0 + 60_000);
    expect(await act(world, 1, { type: "roll" })).toEqual({ kind: "not_your_turn", version: 1 });
    expect(world.calls.turnClock).toBe(0);
  });
});

describe("sin LLM ni cupo", () => {
  it("la tirada y el movimiento automáticos no llaman al selector ni consumen cupo", async () => {
    const world = await setup(twoOnTrack());
    const spies = llmSpies();
    at(world, T0 + 60_000);
    const rolled = advanced(await advance(world, 1, { ...spies.deps, rollDie: () => 3 }));
    expect(humanMovablePieces(rolled.game.state).length).toBeGreaterThanOrEqual(2);
    at(world, T0 + 120_000);
    advanced(await advance(world, 2, spies.deps));
    expect(spies.select).not.toHaveBeenCalled();
    expect(spies.tryConsume).not.toHaveBeenCalled();
  });

  it("los mismos espías sí se usan en el turno de un personaje con varias jugadas (el selector sigue igual)", async () => {
    const state = put(put(createGame([...CHARACTER_IDS]), "ai-pink", 0, 5), "ai-pink", 1, 20);
    state.dice = 3;
    const world = await setup(state);
    const spies = llmSpies();
    advanced(await advance(world, 1, spies.deps));
    expect(spies.tryConsume).toHaveBeenCalledTimes(1);
    expect(world.calls.turnClock).toBe(0);
  });
});

describe("partidas completas sin que el humano juegue", () => {
  it.each(["pink", "blue"] as const)("humano %s ausente: el servidor juega por él solo al vencer cada plazo y la partida termina", async (color) => {
    const world = await setup(createHumanMatch(color));
    const spies = llmSpies();
    let dice = 0;
    const rollDie = () => (dice++ % 6) + 1;
    let humanAuto = 0;
    for (let i = 0; i < 5000; i++) {
      const game = (await world.repository.get(world.id))!;
      if (game.status === "finished") break;
      if (isHumanTurn(game.state)) {
        const start = Date.parse(game.updatedAt);
        at(world, start + HUMAN_TURN_LIMIT_MS - 1);
        expect(await advance(world, game.version, { ...spies.deps, rollDie })).toMatchObject({ kind: "awaiting_human" });
        at(world, start + HUMAN_TURN_LIMIT_MS);
        const result = advanced(await advance(world, game.version, { ...spies.deps, rollDie }));
        expect(result.action.type === "timeout" || ("playerId" in result.action && result.action.playerId === HUMAN_ID)).toBe(true);
        expect(result.action).toEqual(decideAction(game.state, () => (result.action as { value: number }).value));
        humanAuto++;
      } else {
        advanced(await advance(world, game.version, { ...spies.deps, rollDie }));
      }
    }
    const final = (await world.repository.get(world.id))!;
    expect(final.status).toBe("finished");
    expect(humanAuto).toBeGreaterThan(20);
    expect(spies.select).not.toHaveBeenCalledWith(expect.objectContaining({ turn: HUMAN_ID }), expect.anything(), expect.anything());
  });
});

describe("la decisión es la de PostgreSQL (un único instante)", () => {
  /** Reloj falso: lo que diga `expired` frente a lo que parecería con `serverTime`, a propósito contradictorios. */
  function forcedClock(world: World, expired: boolean, serverOffsetMs: number) {
    world.repository.turnClock = async (id, version) => {
      const game = (await world.repository.get(id))!;
      const deadline = Date.parse(game.updatedAt) + HUMAN_TURN_LIMIT_MS;
      return { version: game.version, deadline: iso(deadline), serverTime: iso(deadline + serverOffsetMs), expired: expired && game.version === version };
    };
  }

  it("expired = false manda aunque serverTime parezca posterior al plazo: ni automática ni rechazo de la manual", async () => {
    const world = await setup();
    forcedClock(world, false, +5_000);
    const die = vi.fn(() => 3);
    expect(await advance(world, 1, { rollDie: die })).toMatchObject({ kind: "awaiting_human" });
    expect(die).not.toHaveBeenCalled();
    expect(await act(world, 1, { type: "roll" })).toMatchObject({ kind: "advanced", action: { type: "roll" } });
  });

  it("expired = true manda aunque serverTime parezca anterior: automática en /advance y turn_expired en /actions", async () => {
    const world = await setup();
    forcedClock(world, true, -5_000);
    expect(await act(world, 1, { type: "roll" }, () => 6)).toMatchObject({ kind: "turn_expired", action: { type: "roll", value: 6 } }); // 6 sin fichas fuera: vuelve a tirar
    expect(advanced(await advance(world, 2, { rollDie: () => 1 })).action).toMatchObject({ playerId: HUMAN_ID });
  });
});

describe("errores, reservas y conflictos", () => {
  it("sin el reloj de PostgreSQL (función sin aplicar): nunca juega por el humano, sin reservar ni tirar", async () => {
    const world = await setup();
    world.failures.turnClock = true;
    const onTurnClockError = vi.fn();
    const die = vi.fn(() => 3);
    at(world, T0 + 10 * 60_000);
    expect(await advance(world, 1, { rollDie: die, onTurnClockError })).toEqual({ kind: "awaiting_human", version: 1 });
    expect(onTurnClockError).toHaveBeenCalledTimes(1);
    expect(world.calls.claim).toBe(0);
    expect(die).not.toHaveBeenCalled();
    // El humano sigue pudiendo jugar.
    expect((await act(world, 1, { type: "roll" })).kind).toBe("advanced");
  });

  it("si el reloj falla con la reserva tomada: libera la reserva y no juega", async () => {
    const world = await setup();
    const original = world.repository.turnClock;
    let n = 0;
    world.repository.turnClock = async (...args) => {
      if (++n === 2) throw new Error("caído");
      return original(...args);
    };
    at(world, T0 + 60_000);
    expect(await advance(world, 1)).toEqual({ kind: "awaiting_human", version: 1 });
    expect(world.rows.get(world.id)!.lockToken).toBeNull();
    expect((await world.repository.get(world.id))!.version).toBe(1);
  });

  it("si la partida ya está en otra versión según el reloj: version_conflict sin reservar", async () => {
    const world = await setup();
    const original = world.repository.turnClock;
    world.repository.turnClock = async (...args) => ({ ...(await original(...args))!, version: 5 });
    at(world, T0 + 60_000);
    expect(await advance(world, 1)).toEqual({ kind: "version_conflict", currentVersion: 5 });
    expect(world.calls.claim).toBe(0);
  });

  it("reserva caducada durante la acción automática: lease_expired y nada guardado", async () => {
    const world = await setup();
    const original = world.repository.turnClock;
    let n = 0;
    world.repository.turnClock = async (...args) => {
      const clock = await original(...args);
      if (++n === 2) world.clock.now += LEASE_MS; // la reserva caduca antes de confirmar
      return clock;
    };
    at(world, T0 + 60_000);
    expect(await advance(world, 1)).toEqual({ kind: "lease_expired" });
    const game = (await world.repository.get(world.id))!;
    expect(game.version).toBe(1);
    expect(game.updatedAt).toBe(iso(T0));
  });

  it("otra reserva vigente: turn_in_progress; versión antigua: version_conflict sin consultar el reloj", async () => {
    const world = await setup();
    at(world, T0 + 60_000);
    await world.repository.claim(world.id, 1, "otro");
    expect(await advance(world, 1)).toEqual({ kind: "turn_in_progress" });
    expect((await world.repository.get(world.id))!.version).toBe(1);
    await world.repository.release(world.id, "otro");

    advanced(await advance(world, 1));
    const before = world.calls.turnClock;
    expect(await advance(world, 1)).toEqual({ kind: "version_conflict", currentVersion: 2 });
    expect(world.calls.turnClock).toBe(before);
  });
});

describe("partidas entre personajes", () => {
  it("nunca consultan el reloj del turno humano y avanzan como siempre", async () => {
    const world = await setup(createGame([...CHARACTER_IDS]));
    let dice = 0;
    for (let i = 0; i < 400; i++) {
      const game = (await world.repository.get(world.id))!;
      if (game.status === "finished") break;
      const result = advanced(await advance(world, game.version, { rollDie: () => (dice++ % 6) + 1 }));
      const expected = applyAction(game.state, result.action);
      expect(expected.ok && expected.state).toEqual(result.game.state);
    }
    expect(world.calls.turnClock).toBe(0);
    // Y su respuesta no lleva plazo.
    expect(timerAfterCommit((await world.repository.get(world.id))!)).toBeNull();
  });
});
