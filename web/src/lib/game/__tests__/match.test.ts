import { describe, expect, it } from "vitest";
import {
  COLORS,
  TURN_ORDER,
  applyAction,
  createGame,
  getAvailableMoves,
  type Color,
  type GameState,
} from "@/lib/engine";
import { createSeededRandom, decideAction } from "../ai";
import { CHARACTERS, CHARACTER_IDS, CHARACTER_NAMES, getStrategy } from "../characters";
import {
  HUMAN_ID,
  HUMAN_NAME,
  PLAYER_NAMES,
  canHumanRoll,
  createHumanMatch,
  getHumanColor,
  getHumanPlayer,
  humanMovablePieces,
  isCharacterPlayer,
  isColor,
  isHumanMatch,
  isHumanPlayer,
  isHumanTurn,
  matchPlayerIds,
  playerNames,
} from "../match";
import { GameStateSchema } from "../schemas";

const characterOf = (color: Color) => CHARACTERS.find((c) => c.color === color)!;

describe("identidad del humano", () => {
  it("usa el id `human` y el nombre «Tú», distintos de los personajes", () => {
    expect(HUMAN_ID).toBe("human");
    expect(HUMAN_NAME).toBe("Tú");
    expect(HUMAN_ID).not.toMatch(/^ai-[a-z]+$/); // formato de los personajes (y de game_messages)
    expect(CHARACTER_IDS).not.toContain(HUMAN_ID);
    expect(Object.values(CHARACTER_NAMES)).not.toContain(HUMAN_NAME);
    expect(isHumanPlayer(HUMAN_ID)).toBe(true);
    expect(isCharacterPlayer(HUMAN_ID)).toBe(false);
    for (const id of CHARACTER_IDS) {
      expect(isHumanPlayer(id)).toBe(false);
      expect(isCharacterPlayer(id)).toBe(true);
    }
    expect(isCharacterPlayer("desconocido")).toBe(false);
  });

  it("PLAYER_NAMES contiene a los cuatro personajes con su nombre y al humano", () => {
    expect(PLAYER_NAMES).toEqual({ ...CHARACTER_NAMES, human: "Tú" });
    expect(Object.isFrozen(PLAYER_NAMES)).toBe(true);
  });

  it("isColor solo acepta los cuatro colores del motor", () => {
    for (const color of COLORS) expect(isColor(color)).toBe(true);
    for (const value of ["red", "Pink", " pink", "", null, undefined, 0, {}, ["pink"]]) {
      expect(isColor(value)).toBe(false);
    }
  });
});

describe("matchPlayerIds y createHumanMatch", () => {
  it.each(COLORS)("con %s, el humano ocupa su color y queda fuera el personaje de ese color", (color) => {
    const ids = matchPlayerIds(color);
    expect(ids).toHaveLength(4);
    expect(ids[COLORS.indexOf(color)]).toBe(HUMAN_ID);
    expect(ids).not.toContain(characterOf(color).id);

    const state = createHumanMatch(color);
    expect(state.players.map((p) => p.id)).toEqual(ids);
    expect(getHumanPlayer(state)?.color).toBe(color);
    expect(getHumanColor(state)).toBe(color);
    expect(isHumanMatch(state)).toBe(true);

    // Los otros tres conservan su color del catálogo (y, por su id, su personalidad y estrategia).
    const others = state.players.filter((p) => p.id !== HUMAN_ID);
    expect(others).toHaveLength(3);
    for (const player of others) {
      const character = CHARACTERS.find((c) => c.id === player.id)!;
      expect(player.color).toBe(character.color);
      expect(getStrategy(player.id)).toBe(character.strategy);
    }
  });

  it("es exactamente la partida inicial del motor con esos ids (sin reglas propias)", () => {
    for (const color of COLORS) {
      expect(createHumanMatch(color)).toEqual(createGame(matchPlayerIds(color)));
    }
  });

  it("el primer turno sigue TURN_ORDER: empieza el humano solo si elige rosa", () => {
    expect(TURN_ORDER[0]).toBe("pink");
    for (const color of COLORS) {
      const state = createHumanMatch(color);
      const first = state.players.find((p) => p.color === "pink")!;
      expect(state.turn).toBe(first.id);
      expect(isHumanTurn(state)).toBe(color === "pink");
    }
  });

  it("rechaza un color no válido", () => {
    expect(() => matchPlayerIds("red" as Color)).toThrow(RangeError);
    expect(() => createHumanMatch("" as Color)).toThrow(RangeError);
  });

  it("el estado valida con GameStateSchema (como se guardaría en Supabase)", () => {
    for (const color of COLORS) {
      const state = createHumanMatch(color);
      expect(GameStateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state);
    }
  });

  it("no cambia la partida entre los cuatro personajes", () => {
    const state = createGame([...CHARACTER_IDS]);
    expect(isHumanMatch(state)).toBe(false);
    expect(getHumanPlayer(state)).toBeNull();
    expect(getHumanColor(state)).toBeNull();
    expect(isHumanTurn(state)).toBe(false);
    expect(canHumanRoll(state)).toBe(false);
    expect(humanMovablePieces(state)).toEqual([]);
    expect(playerNames(state)).toEqual(CHARACTER_NAMES);
  });
});

describe("turno del humano", () => {
  const humanFirst = () => createHumanMatch("pink");

  it("puede tirar al empezar su turno, y no puede mover hasta tirar", () => {
    const state = humanFirst();
    expect(canHumanRoll(state)).toBe(true);
    expect(humanMovablePieces(state)).toEqual([]);
  });

  it("tras tirar, sus fichas movibles son las del motor (obligación de salir con un 5)", () => {
    const rolled = applyAction(humanFirst(), { type: "roll", playerId: HUMAN_ID, value: 5 });
    expect(rolled.ok).toBe(true);
    if (!rolled.ok) return;
    expect(canHumanRoll(rolled.state)).toBe(false);
    expect(humanMovablePieces(rolled.state)).toEqual(getAvailableMoves(rolled.state));
    expect(humanMovablePieces(rolled.state).length).toBeGreaterThan(0);
  });

  it("sin movimientos posibles pasa el turno a la IA", () => {
    const rolled = applyAction(humanFirst(), { type: "roll", playerId: HUMAN_ID, value: 3 });
    expect(rolled.ok).toBe(true);
    if (!rolled.ok) return;
    expect(rolled.state.turn).not.toBe(HUMAN_ID);
    expect(isHumanTurn(rolled.state)).toBe(false);
    expect(canHumanRoll(rolled.state)).toBe(false);
    expect(humanMovablePieces(rolled.state)).toEqual([]);
  });

  it("con un bonus pendiente no puede tirar y mueve con el bonus", () => {
    const state: GameState = {
      ...humanFirst(),
      pendingBonus: { playerId: HUMAN_ID, amount: 20, reason: "capture", fromSix: false },
    };
    state.players = state.players.map((p) =>
      p.id === HUMAN_ID ? { ...p, pieces: p.pieces.map((piece, i) => (i === 0 ? { ...piece, state: "track", steps: 3 } : piece)) } : p,
    );
    expect(canHumanRoll(state)).toBe(false);
    expect(humanMovablePieces(state)).toEqual(getAvailableMoves(state));
    expect(humanMovablePieces(state)).toEqual([0]);
  });

  it("con la partida terminada, el humano no tiene turno", () => {
    const state: GameState = { ...humanFirst(), status: "finished", winner: HUMAN_ID, ranking: [HUMAN_ID] };
    expect(isHumanTurn(state)).toBe(false);
    expect(canHumanRoll(state)).toBe(false);
    expect(humanMovablePieces(state)).toEqual([]);
  });

  it("el motor rechaza que otro juegue por el humano o que el humano juegue fuera de su turno", () => {
    const state = humanFirst();
    const intruder = state.players.find((p) => p.id !== HUMAN_ID)!.id;
    expect(applyAction(state, { type: "roll", playerId: intruder, value: 5 })).toEqual({ ok: false, error: "NOT_YOUR_TURN" });

    const aiFirst = createHumanMatch("blue"); // empieza Brava (rosa)
    expect(applyAction(aiFirst, { type: "roll", playerId: HUMAN_ID, value: 5 })).toEqual({ ok: false, error: "NOT_YOUR_TURN" });
  });
});

describe("playerNames", () => {
  it("nombra a los jugadores de la partida, con el humano como «Tú»", () => {
    for (const color of COLORS) {
      const state = createHumanMatch(color);
      const names = playerNames(state);
      expect(Object.keys(names).sort()).toEqual(state.players.map((p) => p.id).sort());
      expect(names[HUMAN_ID]).toBe("Tú");
      expect(names[characterOf(color).id]).toBeUndefined();
      for (const p of state.players) if (p.id !== HUMAN_ID) expect(names[p.id]).toBe(CHARACTER_NAMES[p.id]);
    }
  });
});

describe("partidas completas con un humano", () => {
  // El humano se simula con una política sencilla (la primera ficha movible); los personajes, con su IA.
  // Comprueba que el motor lleva estas partidas de principio a fin sin reglas nuevas.
  it.each(COLORS)("humano con %s: la partida termina, solo con jugadas legales y turnos correctos", (color) => {
    const random = createSeededRandom(COLORS.indexOf(color) + 101);
    const rollDie = () => 1 + Math.floor(random() * 6);
    let state = createHumanMatch(color);
    let humanActions = 0;

    for (let step = 0; step < 20_000 && state.status === "playing"; step++) {
      let action;
      if (isHumanTurn(state)) {
        humanActions++;
        if (canHumanRoll(state)) {
          action = { type: "roll" as const, playerId: HUMAN_ID, value: rollDie() };
        } else {
          const movable = humanMovablePieces(state);
          expect(movable.length).toBeGreaterThan(0); // con dado o bonus siempre hay jugada (si no, el motor pasa)
          action = { type: "move" as const, playerId: HUMAN_ID, pieceIndex: movable[0] };
        }
      } else {
        expect(state.turn).not.toBe(HUMAN_ID);
        expect(canHumanRoll(state)).toBe(false);
        expect(humanMovablePieces(state)).toEqual([]);
        action = decideAction(state, rollDie, random);
        expect(action.type).not.toBe("timeout");
      }
      const result = applyAction(state, action);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      state = result.state;
    }

    expect(state.status).toBe("finished");
    expect(state.ranking).toHaveLength(4);
    expect(state.ranking).toContain(HUMAN_ID);
    expect(state.ranking).not.toContain(characterOf(color).id);
    expect(humanActions).toBeGreaterThan(0);
    expect(GameStateSchema.safeParse(state).success).toBe(true);
  });
});
