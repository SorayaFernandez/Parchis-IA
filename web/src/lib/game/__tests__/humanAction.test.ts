// Acciones del jugador humano y su convivencia con el avance de la IA, sobre el repositorio en memoria (que
// reproduce `games_guard`: versión, token y reserva de 20 s con reloj controlable).

import { describe, expect, it, vi } from "vitest";
import { COLORS, applyAction, type GameState, type PieceState } from "@/lib/engine";
import { advanceGame, type AdvanceResult } from "../advance";
import { createSeededRandom } from "../ai";
import { humanAct, type HumanIntent } from "../humanAction";
import { HUMAN_ID, canHumanRoll, createHumanMatch, humanMovablePieces, isHumanTurn } from "../match";
import type { GamesRepository } from "../repository";
import { LEASE_MS, createMemoryRepository } from "./memoryRepository";

let tokens = 0;
const newToken = () => `token-${++tokens}`;

/** Partida humana guardada (v1) con el estado indicado. */
async function setup(state: GameState = createHumanMatch("pink")) {
  const world = createMemoryRepository();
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

const act = (world: { repository: GamesRepository; id: string }, version: number, intent: HumanIntent, die = () => 5) =>
  humanAct(world.id, version, intent, { repository: world.repository, rollDie: die, newToken });

const advance = (world: { repository: GamesRepository; id: string }, version: number, die = () => 3) =>
  advanceGame(world.id, version, { repository: world.repository, rollDie: die, newToken });

const advanced = (result: AdvanceResult) => {
  expect(result.kind).toBe("advanced");
  if (result.kind !== "advanced") throw new Error(result.kind);
  return result;
};

describe("humanAct: tiradas y movimientos", () => {
  it("tira con el dado del servidor y, con un 5, saca una ficha de casa", async () => {
    const world = await setup();
    const die = vi.fn(() => 5);
    const rolled = advanced(await act(world, 1, { type: "roll" }, die));
    expect(die).toHaveBeenCalledTimes(1);
    expect(rolled.action).toEqual({ type: "roll", playerId: HUMAN_ID, value: 5 });
    expect(rolled.game.version).toBe(2);
    expect(humanMovablePieces(rolled.game.state)).toEqual([0, 1, 2, 3]);

    const moved = advanced(await act(world, 2, { type: "move", pieceIndex: 2 }));
    expect(moved.action).toEqual({ type: "move", playerId: HUMAN_ID, pieceIndex: 2 });
    expect(moved.events[0]).toMatchObject({ type: "piece_moved", playerId: HUMAN_ID, pieceIndex: 2 });
    expect(moved.game.version).toBe(3);
    // Lo guardado es exactamente lo que produce el motor.
    const expected = applyAction(rolled.game.state, moved.action);
    expect(expected.ok && expected.state).toEqual(moved.game.state);
    expect(world.rows.get(world.id)!.lockToken).toBeNull();
  });

  it("sin movimientos posibles, la tirada pasa el turno a la IA", async () => {
    const world = await setup();
    const rolled = advanced(await act(world, 1, { type: "roll" }, () => 3));
    expect(rolled.events.map((e) => e.type)).toEqual(["dice_rolled", "no_moves", "turn_changed"]);
    expect(isHumanTurn(rolled.game.state)).toBe(false);
  });

  it("jugadas ilegales: 422 con el código del motor, sin reservar ni tirar el dado", async () => {
    const world = await setup();
    const die = vi.fn(() => 5);
    expect(await act(world, 1, { type: "move", pieceIndex: 0 }, die)).toEqual({ kind: "illegal_action", version: 1, reason: "ROLL_FIRST" });

    advanced(await act(world, 1, { type: "roll" }, die)); // un 5: obligado a salir
    die.mockClear();
    const claims = world.calls.claim;
    expect(await act(world, 2, { type: "roll" }, die)).toEqual({ kind: "illegal_action", version: 2, reason: "DICE_ALREADY_ROLLED" });
    expect(world.calls.claim).toBe(claims);
    expect(die).not.toHaveBeenCalled();
    expect(world.rows.get(world.id)!.game.version).toBe(2);
  });

  it("obligación de salir de casa con un 5 (MUST_EXIT_HOME)", async () => {
    const state = put(createHumanMatch("pink"), HUMAN_ID, 0, 10);
    const world = await setup(state);
    advanced(await act(world, 1, { type: "roll" }, () => 5));
    expect(await act(world, 2, { type: "move", pieceIndex: 0 })).toEqual({ kind: "illegal_action", version: 2, reason: "MUST_EXIT_HOME" });
    advanced(await act(world, 2, { type: "move", pieceIndex: 1 }));
  });

  it("con un bonus pendiente no puede tirar (BONUS_PENDING) y mueve con el bonus", async () => {
    const state: GameState = {
      ...put(createHumanMatch("pink"), HUMAN_ID, 0, 3),
      pendingBonus: { playerId: HUMAN_ID, amount: 20, reason: "capture", fromSix: false },
    };
    const world = await setup(state);
    expect(await act(world, 1, { type: "roll" })).toEqual({ kind: "illegal_action", version: 1, reason: "BONUS_PENDING" });
    const moved = advanced(await act(world, 1, { type: "move", pieceIndex: 0 }));
    expect(moved.events[0]).toMatchObject({ type: "piece_moved", distance: 20, withBonus: true });
    expect(isHumanTurn(moved.game.state)).toBe(false); // el bonus no venía de un 6
  });

  it("un bonus que venía de un 6 repite tirada después de usarlo", async () => {
    const state: GameState = {
      ...put(createHumanMatch("pink"), HUMAN_ID, 0, 3),
      pendingBonus: { playerId: HUMAN_ID, amount: 10, reason: "goal", fromSix: true },
    };
    const world = await setup(state);
    const moved = advanced(await act(world, 1, { type: "move", pieceIndex: 0 }));
    expect(moved.events.map((e) => e.type)).toContain("roll_again");
    expect(canHumanRoll(moved.game.state)).toBe(true);
  });

  it("con un 6 vuelve a tirar: el turno sigue siendo del humano y la IA sigue sin poder jugar", async () => {
    const world = await setup(put(createHumanMatch("pink"), HUMAN_ID, 0, 3));
    advanced(await act(world, 1, { type: "roll" }, () => 6));
    const moved = advanced(await act(world, 2, { type: "move", pieceIndex: 0 }));
    expect(moved.events.map((e) => e.type)).toContain("roll_again");
    expect(canHumanRoll(moved.game.state)).toBe(true);
    expect(await advance(world, 3)).toMatchObject({ kind: "awaiting_human", version: 3 });
  });

  it("tercer 6 seguido: la última ficha movida vuelve a casa y pasa el turno", async () => {
    const state: GameState = { ...put(createHumanMatch("pink"), HUMAN_ID, 0, 10), sixesInTurn: 2, lastMovedPiece: { playerId: HUMAN_ID, pieceIndex: 0 } };
    const world = await setup(state);
    const rolled = advanced(await act(world, 1, { type: "roll" }, () => 6));
    expect(rolled.events).toContainEqual({ type: "third_six_penalty", playerId: HUMAN_ID, pieceIndex: 0 });
    expect(isHumanTurn(rolled.game.state)).toBe(false);
  });
});

describe("turnos: el humano y la IA nunca juegan el turno del otro", () => {
  it("fuera de su turno, el humano recibe not_your_turn sin reservar", async () => {
    const world = await setup(createHumanMatch("blue")); // empieza Brava (rosa)
    expect(await act(world, 1, { type: "roll" })).toEqual({ kind: "not_your_turn", version: 1 });
    expect(world.calls.claim).toBe(0);
  });

  it("en una partida sin humano, cualquier acción humana es not_your_turn", async () => {
    const { createGame } = await import("@/lib/engine");
    const { CHARACTER_IDS } = await import("../characters");
    const world = await setup(createGame([...CHARACTER_IDS]));
    expect(await act(world, 1, { type: "roll" })).toEqual({ kind: "not_your_turn", version: 1 });
    expect(world.calls.claim).toBe(0);
  });

  it("en el turno del humano, la IA recibe awaiting_human sin reservar; en el suyo, avanza", async () => {
    const world = await setup(createHumanMatch("pink"));
    expect(await advance(world, 1)).toMatchObject({ kind: "awaiting_human", version: 1 });
    expect(world.calls.claim).toBe(0);
    advanced(await act(world, 1, { type: "roll" }, () => 3)); // sin movimientos: pasa a la IA
    advanced(await advance(world, 2));
  });

  it("estado reservado distinto del leído: se revalida con la reserva y se libera sin aplicar nada", async () => {
    // Una lectura desfasada (réplica, caché) dice que le toca a la IA, pero el estado reservado es del humano,
    // y al revés. La comprobación sobre el estado reservado manda.
    const humanTurn = createHumanMatch("pink");
    const aiTurn: GameState = { ...humanTurn, turn: humanTurn.players.find((p) => p.color === "blue")!.id };
    for (const [read, reserved, run, expected] of [
      [aiTurn, humanTurn, (w: Awaited<ReturnType<typeof setup>>) => advance(w, 1), "awaiting_human"],
      [humanTurn, aiTurn, (w: Awaited<ReturnType<typeof setup>>) => act(w, 1, { type: "roll" }), "not_your_turn"],
    ] as const) {
      const world = await setup(reserved);
      const stale = { ...world.repository, get: async (id: string) => {
        const game = await world.repository.get(id);
        return game && game.version === 1 ? { ...game, state: read } : game;
      } };
      const result = await run({ ...world, repository: stale });
      expect(result.kind).toBe(expected);
      expect(world.calls.commit).toBe(0);
      expect(world.calls.release).toBe(1);
      expect(world.rows.get(world.id)!.lockToken).toBeNull();
      expect(world.rows.get(world.id)!.game.version).toBe(1);
    }
  });
});

describe("concurrencia, reintentos y fallos", () => {
  it("dos acciones simultáneas con la misma versión: solo una se aplica", async () => {
    const world = await setup();
    const die = vi.fn(() => 5);
    const results = await Promise.all([act(world, 1, { type: "roll" }, die), act(world, 1, { type: "roll" }, die)]);
    expect(results.filter((r) => r.kind === "advanced")).toHaveLength(1);
    expect(["turn_in_progress", "version_conflict"]).toContain(results.find((r) => r.kind !== "advanced")!.kind);
    expect(die).toHaveBeenCalledTimes(1);
    expect(world.calls.commit).toBe(1);
    expect(world.rows.get(world.id)!.game.version).toBe(2);
  });

  it("diez peticiones simultáneas (doble clic, varias pestañas): una sola versión nueva", async () => {
    const world = await setup();
    const results = await Promise.all(Array.from({ length: 10 }, () => act(world, 1, { type: "roll" })));
    expect(results.filter((r) => r.kind === "advanced")).toHaveLength(1);
    expect(world.rows.get(world.id)!.game.version).toBe(2);
  });

  it("acción humana y avance de la IA a la vez sobre la misma versión: nunca juegan los dos", async () => {
    // Turno del humano: la IA no reserva.
    const world = await setup();
    const [human, ai] = await Promise.all([act(world, 1, { type: "roll" }, () => 3), advance(world, 1)]);
    expect(human.kind).toBe("advanced");
    expect(ai).toMatchObject({ kind: "awaiting_human", version: 1 });
    // Turno de la IA: el humano no reserva.
    const v = world.rows.get(world.id)!.game.version;
    const [ai2, human2] = await Promise.all([advance(world, v), act(world, v, { type: "roll" })]);
    expect(ai2.kind).toBe("advanced");
    expect(human2).toEqual({ kind: "not_your_turn", version: v });
    expect(world.rows.get(world.id)!.game.version).toBe(v + 1);
  });

  it("reintento tras una acción confirmada (respuesta perdida): version_conflict, sin repetir la tirada", async () => {
    const world = await setup();
    const die = vi.fn(() => 5);
    advanced(await act(world, 1, { type: "roll" }, die));
    expect(await act(world, 1, { type: "roll" }, die)).toEqual({ kind: "version_conflict", currentVersion: 2 });
    expect(die).toHaveBeenCalledTimes(1);
  });

  it("reserva ajena vigente: turn_in_progress; caducada: se puede actuar", async () => {
    const world = await setup();
    await world.repository.claim(world.id, 1, "ajeno");
    expect(await act(world, 1, { type: "roll" })).toEqual({ kind: "turn_in_progress" });
    world.clock.now += LEASE_MS + 1;
    advanced(await act(world, 1, { type: "roll" }));
  });

  it("reserva caducada antes de confirmar: lease_expired y nada guardado", async () => {
    const world = await setup();
    const slowDie = () => {
      world.clock.now += LEASE_MS + 1; // la reserva caduca mientras se resuelve
      return 5;
    };
    expect(await act(world, 1, { type: "roll" }, slowDie)).toEqual({ kind: "lease_expired" });
    expect(world.rows.get(world.id)!.game.version).toBe(1);
  });

  it("error al confirmar: se propaga y se libera la reserva sin guardar", async () => {
    const world = await setup();
    const failing = { ...world.repository, commit: async () => { throw new Error("red"); } };
    await expect(act({ ...world, repository: failing }, 1, { type: "roll" })).rejects.toThrow("red");
    expect(world.rows.get(world.id)!.lockToken).toBeNull();
    expect(world.rows.get(world.id)!.game.version).toBe(1);
  });

  it("no existe / partida terminada", async () => {
    const world = await setup();
    expect(await humanAct("00000000-0000-4000-8000-999999999999", 1, { type: "roll" }, { repository: world.repository, rollDie: () => 5, newToken }))
      .toEqual({ kind: "not_found" });
    const finished = await setup({ ...createHumanMatch("pink"), status: "finished", winner: HUMAN_ID, ranking: [HUMAN_ID] });
    expect(await act(finished, 1, { type: "roll" })).toEqual({ kind: "game_finished", version: 1 });
  });
});

describe("partidas completas: humano por acciones y la IA por el avance", () => {
  it.each(COLORS)("humano con %s: termina con versiones consecutivas y solo jugadas legales", async (color) => {
    const random = createSeededRandom(COLORS.indexOf(color) + 7);
    const die = () => 1 + Math.floor(random() * 6);
    const world = await setup(createHumanMatch(color));
    let version = 1;
    let humanActions = 0;
    for (let step = 0; step < 5000; step++) {
      const game = (await world.repository.get(world.id))!;
      if (game.status === "finished") break;
      let result: AdvanceResult;
      if (isHumanTurn(game.state)) {
        humanActions++;
        expect(await advance(world, version)).toMatchObject({ kind: "awaiting_human", version });
        const intent: HumanIntent = canHumanRoll(game.state) ? { type: "roll" } : { type: "move", pieceIndex: humanMovablePieces(game.state).at(-1)! };
        result = await act(world, version, intent, die);
      } else {
        expect((await act(world, version, { type: "roll" })).kind).toBe("not_your_turn");
        result = await advance(world, version, die);
      }
      expect(advanced(result).game.version).toBe(++version);
    }
    const final = (await world.repository.get(world.id))!;
    expect(final.status).toBe("finished");
    expect(final.state.ranking).toContain(HUMAN_ID);
    expect(humanActions).toBeGreaterThan(10);
    expect(world.rows.get(world.id)!.lockToken).toBeNull();
  });
});
