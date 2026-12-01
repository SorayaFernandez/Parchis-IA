import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyAction, getAvailableMoves, type GameState } from "@/lib/engine";
import { createGame } from "@/lib/engine";
import { CHARACTER_IDS } from "../characters";
import type { HumanActionError } from "../live";
import { HUMAN_ID, PLAYER_NAMES, createHumanMatch } from "../match";
import {
  actionErrorText,
  autoMovePiece,
  canPlayerRoll,
  checkSeat,
  equivalentMovePiece,
  playerStatus,
  playerStatusText,
  resolveRole,
  selectablePieces,
  type PlayerContext,
} from "../playerView";

const player = (over: Partial<PlayerContext> = {}): PlayerContext => ({ role: "player", awaitingHuman: true, acting: false, animating: false, ...over });
const put = (state: GameState, pieceIndex: number, steps: number): GameState => {
  const next = structuredClone(state);
  const piece = next.players.find((p) => p.id === HUMAN_ID)!.pieces[pieceIndex];
  piece.state = "track";
  piece.steps = steps;
  return next;
};
const rolled = (state: GameState, value: number) => {
  const result = applyAction(state, { type: "roll", playerId: HUMAN_ID, value });
  if (!result.ok) throw new Error(result.error);
  return result.state;
};

describe("rol de quien mira", () => {
  it("solo juega con el asiento confirmado y sin haberlo perdido; si no, espectador", () => {
    expect(resolveRole({ humanMatch: true, seat: true, seatLost: false })).toBe("player");
    expect(resolveRole({ humanMatch: true, seat: null, seatLost: false })).toBe("spectator"); // aún sin comprobar
    expect(resolveRole({ humanMatch: true, seat: false, seatLost: false })).toBe("spectator"); // sin asiento / de otra partida
    expect(resolveRole({ humanMatch: true, seat: true, seatLost: true })).toBe("spectator"); // perdido (no_seat)
    expect(resolveRole({ humanMatch: false, seat: true, seatLost: false })).toBe("spectator"); // partida entre personajes
  });
});

describe("estado del jugador, dado y fichas", () => {
  const start = createHumanMatch("pink"); // empieza el humano

  it("su turno sin tirar: puede lanzar el dado y no hay fichas que elegir", () => {
    expect(playerStatus(start, player())).toEqual({ kind: "your_roll" });
    expect(canPlayerRoll(start, player())).toBe(true);
    expect(selectablePieces(start, player())).toEqual([]);
    expect(playerStatusText(playerStatus(start, player()), PLAYER_NAMES)).toBe("Tu turno: lanza el dado");
  });

  it("no puede lanzar durante una acción, una animación, si aún llegan versiones, como espectador ni en el turno de una IA", () => {
    for (const ctx of [player({ acting: true }), player({ animating: true }), player({ awaitingHuman: false }), player({ role: "spectator" })]) {
      expect(canPlayerRoll(start, ctx)).toBe(false);
    }
    expect(playerStatusText(playerStatus(start, player({ acting: true })), PLAYER_NAMES)).toBe("Enviando tu jugada…");
    expect(playerStatusText(playerStatus(start, player({ animating: true })), PLAYER_NAMES)).toBe("Moviendo ficha…");
    const aiTurn = createHumanMatch("blue"); // empieza Brava
    expect(canPlayerRoll(aiTurn, player({ awaitingHuman: false }))).toBe(false);
    expect(playerStatusText(playerStatus(aiTurn, player({ awaitingHuman: false })), PLAYER_NAMES)).toBe("Turno de Brava");
    expect(playerStatusText(playerStatus(start, player({ role: "spectator" })), PLAYER_NAMES)).toBe("Estás viendo la partida");
  });

  it("tras tirar, solo son seleccionables sus fichas legales (las del motor); con varias, hay que elegir", () => {
    const state = rolled(put(put(start, 0, 3), 1, 10), 4);
    const pieces = selectablePieces(state, player());
    expect(pieces).toEqual(getAvailableMoves(state));
    expect(pieces).toEqual([0, 1]);
    expect(autoMovePiece(state, player())).toBeNull();
    expect(canPlayerRoll(state, player())).toBe(false);
    expect(playerStatusText(playerStatus(state, player()), PLAYER_NAMES)).toBe("Elige qué ficha mueves");
    // Ni durante una acción ni como espectador.
    expect(selectablePieces(state, player({ acting: true }))).toEqual([]);
    expect(selectablePieces(state, player({ role: "spectator" }))).toEqual([]);
  });

  it("con una sola jugada legal, NO se mueve sola: es la única ficha pulsable (con un 5, sacar ficha es obligatorio)", () => {
    const single = rolled(put(start, 0, 3), 4); // solo la ficha 0 está fuera
    expect(autoMovePiece(single, player())).toBeNull();
    expect(selectablePieces(single, player())).toEqual([0]);
    expect(playerStatus(single, player())).toMatchObject({ kind: "your_move", pieces: [0], auto: null });
    expect(playerStatusText(playerStatus(single, player()), PLAYER_NAMES)).toBe("Solo puedes mover una ficha: púlsala en el tablero");
    // Con bonus y una sola ficha que pueda usarlo, igual: se elige en el tablero.
    const bonus: GameState = { ...put(start, 0, 3), pendingBonus: { playerId: HUMAN_ID, amount: 10, reason: "goal", fromSix: false } };
    expect(selectablePieces(bonus, player())).toEqual([0]);
    expect(autoMovePiece(bonus, player())).toBeNull();
    expect(playerStatusText(playerStatus(bonus, player()), PLAYER_NAMES)).toBe("Bonus de +10: solo puedes mover una ficha, púlsala en el tablero");
    const five = rolled(put(start, 0, 3), 5); // obligado a salir: tres fichas en casa
    expect(selectablePieces(five, player())).toEqual(getAvailableMoves(five));
    expect(selectablePieces(five, player())).not.toContain(0);
  });

  it("bonus pendiente: elige ficha para el bonus", () => {
    const state: GameState = { ...put(put(start, 0, 3), 1, 10), pendingBonus: { playerId: HUMAN_ID, amount: 20, reason: "capture", fromSix: false } };
    expect(playerStatus(state, player())).toMatchObject({ kind: "your_bonus", amount: 20 });
    expect(playerStatusText(playerStatus(state, player()), PLAYER_NAMES)).toBe("Bonus de +20: elige qué ficha mueves");
    expect(canPlayerRoll(state, player())).toBe(false);
  });

  it("terminada: sin acciones; si gana el humano, lo dice", () => {
    const won: GameState = { ...start, status: "finished", winner: HUMAN_ID, ranking: [HUMAN_ID] };
    expect(canPlayerRoll(won, player())).toBe(false);
    expect(selectablePieces(won, player())).toEqual([]);
    expect(playerStatusText(playerStatus(won, player()), PLAYER_NAMES)).toBe("¡Has ganado la partida!");
    const lost: GameState = { ...start, status: "finished", winner: "ai-blue", ranking: ["ai-blue"] };
    expect(playerStatusText(playerStatus(lost, player({ role: "spectator" })), PLAYER_NAMES)).toBe("La partida ha terminado");
    const done: GameState = { ...start, turn: "ai-blue", ranking: [HUMAN_ID] };
    expect(playerStatusText(playerStatus(done, player()), PLAYER_NAMES)).toBe("Has terminado en 1º lugar: los demás siguen jugando");
  });

  it("partida entre personajes: el humano no existe, nada seleccionable", () => {
    const ai = createGame([...CHARACTER_IDS]);
    expect(canPlayerRoll(ai, player())).toBe(false);
  });
});

describe("mensajes de error", () => {
  it("frases comprensibles, sin códigos internos del motor ni de la API", () => {
    const errors: HumanActionError[] = ["busy", "not_your_turn", "illegal_action", "no_seat", "conflict", "finished", "rate_limited", "unavailable", "network", "stopped"];
    for (const error of errors) {
      const text = actionErrorText(error, { reason: "MUST_EXIT_HOME", retryAfterMs: 4000 });
      expect(text.length).toBeGreaterThan(10);
      expect(text).not.toMatch(/[A-Z]{3,}_[A-Z]+|no_seat|illegal_action|not_your_turn|version_conflict|turn_in_progress/);
    }
    expect(actionErrorText("illegal_action", { reason: "MUST_EXIT_HOME" })).toBe("Con un 5 tienes que sacar una ficha de casa.");
    expect(actionErrorText("illegal_action", { reason: "MUST_BREAK_BLOCKADE" })).toBe("Con un 6 tienes que abrir tu barrera.");
    expect(actionErrorText("illegal_action", { reason: "ALGO_RARO" })).toBe("Esa jugada no está permitida ahora.");
    expect(actionErrorText("illegal_action")).toBe("Esa jugada no está permitida ahora.");
    expect(actionErrorText("rate_limited", { retryAfterMs: 4000 })).toBe("Demasiadas jugadas seguidas. Espera 4 s y vuelve a intentarlo.");
    expect(actionErrorText("no_seat")).toContain("Puedes seguir viéndola");
    expect(actionErrorText("conflict")).toContain("otra jugada en curso");
  });
});

describe("comprobación del asiento desde el navegador", () => {
  const ID = "751bb3b5-52dc-4e00-86eb-3085d4357dad";

  it("GET del mismo origen a /api/games/[id]/seat, sin caché; solo `seated: true` da asiento", async () => {
    const fetch = vi.fn(async () => Response.json({ seated: true }));
    expect(await checkSeat(fetch as unknown as typeof globalThis.fetch, ID)).toBe(true);
    expect(fetch).toHaveBeenCalledWith(`/api/games/${ID}/seat`, { cache: "no-store", credentials: "same-origin" });
    for (const response of [Response.json({ seated: false }), Response.json({ seated: "true" }), Response.json({}), new Response("x"), Response.json({ seated: true }, { status: 429 })]) {
      expect(await checkSeat((async () => response) as unknown as typeof globalThis.fetch, ID)).toBe(false);
    }
    expect(await checkSeat((async () => { throw new TypeError("fetch failed"); }) as unknown as typeof globalThis.fetch, ID)).toBe(false);
  });

  it("ningún código del navegador lee las cookies (la del asiento es HttpOnly) ni conoce el token", () => {
    const root = fileURLToPath(new URL("../../../", import.meta.url)); // src/
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) {
          if (entry !== "__tests__") walk(path);
        } else if (/\.(ts|tsx)$/.test(entry)) files.push(path);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(50);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/document\.cookie/);
      // El nombre de la cookie y la verificación del token solo existen en código de servidor.
      if (text.includes("__Host-parchis_seat") || text.includes("verifySeat(")) {
        expect(text.includes('import "server-only"') || file.includes(join("app", "")), file).toBe(true);
        expect(text, file).not.toMatch(/^"use client"/);
      }
    }
  });
});

describe("jugadas equivalentes (selección automática)", () => {
  const start = createHumanMatch("pink");
  const legal = (state: GameState) => getAvailableMoves(state);

  it("un 5 con las cuatro fichas en casa: todas equivalentes → se mueve sola la de índice más bajo", () => {
    const state = rolled(start, 5);
    expect(legal(state)).toEqual([0, 1, 2, 3]);
    expect(equivalentMovePiece(state, legal(state))).toBe(0);
    expect(autoMovePiece(state, player())).toBe(0);
    expect(playerStatus(state, player())).toMatchObject({ kind: "your_move", pieces: [0, 1, 2, 3], auto: 0 });
    expect(playerStatusText(playerStatus(state, player()), PLAYER_NAMES)).toBe("Todas tus jugadas son iguales: se mueve sola");
  });

  it("un 5 con fichas en casa de distinto orden de llegada (una volvió a casa) y otras fuera: siguen siendo equivalentes", () => {
    const base = put(put(start, 0, 12), 3, 30);
    base.players.find((p) => p.id === HUMAN_ID)!.pieces[1].arrivalOrder = 7; // capturada antes: conserva su orden
    const state = rolled(base, 5);
    expect(legal(state)).toEqual([1, 2]); // el motor obliga a sacar de casa
    expect(equivalentMovePiece(state, legal(state))).toBe(1);
    expect(autoMovePiece(state, player())).toBe(1);
  });

  it("un 5 sin poder salir (dos fichas propias en la salida) y fichas en sitios distintos: no equivalentes → elegir", () => {
    const state = rolled(put(put(put(start, 0, 0), 1, 0), 2, 10), 5);
    const options = legal(state);
    expect(options.length).toBeGreaterThan(1);
    expect(equivalentMovePiece(state, options)).toBeNull();
    expect(autoMovePiece(state, player())).toBeNull();
    expect(playerStatusText(playerStatus(state, player()), PLAYER_NAMES)).toBe("Elige qué ficha mueves");
  });

  it("sin jugadas equivalentes: con varias distintas hay que elegir y con una sola también (se pulsa en el tablero)", () => {
    const two = rolled(put(put(start, 0, 3), 1, 10), 4);
    expect(equivalentMovePiece(two, legal(two))).toBeNull();
    expect(autoMovePiece(two, player())).toBeNull();
    const one = rolled(put(start, 0, 3), 4);
    expect(autoMovePiece(one, player())).toBeNull();
    expect(equivalentMovePiece(one, legal(one))).toBeNull(); // con una sola no hace falta compararlas
    // Bonus con fichas en sitios distintos: elegir.
    const bonus: GameState = { ...put(put(start, 0, 3), 1, 10), pendingBonus: { playerId: HUMAN_ID, amount: 20, reason: "capture", fromSix: false } };
    expect(autoMovePiece(bonus, player())).toBeNull();
    // Ni como espectador ni durante una acción.
    const five = rolled(start, 5);
    expect(autoMovePiece(five, player({ role: "spectator" }))).toBeNull();
    expect(autoMovePiece(five, player({ acting: true }))).toBeNull();
  });

  it("en partidas simuladas, cuando hay equivalencia, todas las jugadas dejan la misma clasificación de fichas por zona", async () => {
    const { getPlayerSummaries } = await import("@/lib/hud/summary");
    const { createSeededRandom, decideAction } = await import("../ai");
    const random = createSeededRandom(5);
    const die = () => 1 + Math.floor(random() * 6);
    let found = 0;
    for (const color of ["pink", "green"] as const) {
      let state = createHumanMatch(color);
      for (let i = 0; i < 4000 && state.status === "playing"; i++) {
        const options = state.turn === HUMAN_ID && (state.dice !== null || state.pendingBonus) ? legal(state) : [];
        const auto = equivalentMovePiece(state, options);
        if (auto !== null) {
          found++;
          const summaries = options.map((pieceIndex) => {
            const r = applyAction(state, { type: "move", playerId: HUMAN_ID, pieceIndex });
            return r.ok ? JSON.stringify(getPlayerSummaries(r.state)) : "ilegal";
          });
          expect(new Set(summaries).size).toBe(1);
          expect(options).toContain(auto);
        }
        const action = state.turn === HUMAN_ID ? (state.dice === null && !state.pendingBonus ? { type: "roll" as const, playerId: HUMAN_ID, value: die() } : { type: "move" as const, playerId: HUMAN_ID, pieceIndex: options.at(-1)! }) : decideAction(state, die, random);
        const result = applyAction(state, action);
        if (!result.ok) throw new Error(result.error);
        state = result.state;
      }
    }
    expect(found).toBeGreaterThan(0);
  });
});
