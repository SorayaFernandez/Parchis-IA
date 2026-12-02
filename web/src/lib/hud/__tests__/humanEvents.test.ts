// Registro de jugadas con el jugador humano: segunda persona, nunca «Tú» como si fuera un nombre en tercera persona.
import { describe, expect, it } from "vitest";
import type { GameEvent } from "@/lib/engine";
import { CHARACTER_NAMES } from "@/lib/game/characters";
import { HUMAN_ID, PLAYER_NAMES } from "@/lib/game/match";
import { describeEvent } from "../events";

const pos = (state: "base" | "track", steps: number) => ({ state, steps });
const H = HUMAN_ID;

describe("describeEvent con el jugador humano", () => {
  it("cuenta las jugadas del humano en segunda persona", () => {
    const cases: [GameEvent, string][] = [
      [{ type: "dice_rolled", playerId: H, value: 3 }, "Has sacado un 3"],
      [{ type: "no_moves", playerId: H, value: 4 }, "No puedes mover con un 4"],
      [{ type: "piece_moved", playerId: H, pieceIndex: 0, distance: 1, from: pos("base", -1), to: pos("track", 0), withBonus: false }, "Sacas una ficha de casa"],
      [{ type: "piece_moved", playerId: H, pieceIndex: 1, distance: 5, from: pos("track", 2), to: pos("track", 7), withBonus: false }, "Avanzas 5"],
      [{ type: "piece_moved", playerId: H, pieceIndex: 1, distance: 20, from: pos("track", 2), to: pos("track", 22), withBonus: true }, "Avanzas 20 de bonus"],
      [{ type: "piece_captured", playerId: H, victimId: "ai-blue", victimPieceIndex: 0, cell: 40 }, "Capturas una ficha de Chispa"],
      [{ type: "piece_captured", playerId: "ai-pink", victimId: H, victimPieceIndex: 0, cell: 40 }, "Brava te captura una ficha"],
      [{ type: "piece_reached_goal", playerId: H, pieceIndex: 2 }, "Llevas una ficha a la meta"],
      [{ type: "bonus_granted", playerId: H, amount: 20, reason: "capture" }, "Bonus de +20 para ti"],
      [{ type: "bonus_lost", playerId: H, amount: 10, reason: "goal" }, "Pierdes el bonus de +10: no puedes usarlo"],
      [{ type: "third_six_penalty", playerId: H, pieceIndex: null }, "Tercer 6: pierdes el turno"],
      [{ type: "third_six_penalty", playerId: H, pieceIndex: 2 }, "Tercer 6: tu última ficha vuelve a casa"],
      [{ type: "roll_again", playerId: H }, "Vuelves a tirar"],
      [{ type: "turn_timeout", playerId: H }, "Se te ha acabado el tiempo"],
      [{ type: "player_finished", playerId: H, place: 1 }, "Terminas en 1º lugar"],
      [{ type: "game_finished", winner: H, ranking: [H, "ai-blue"] }, "Fin de la partida: has ganado"],
      [{ type: "game_finished", winner: "ai-green", ranking: ["ai-green", H] }, "Fin de la partida: gana Abuela Pilar"],
    ];
    for (const [event, text] of cases) {
      expect(describeEvent(event, PLAYER_NAMES)).toBe(text);
      expect(describeEvent(event, PLAYER_NAMES)).not.toMatch(/\bTú\b/);
    }
    expect(describeEvent({ type: "turn_changed", playerId: H }, PLAYER_NAMES)).toBeNull();
  });

  it("las jugadas de los personajes no cambian (con o sin el humano en el mapa de nombres)", () => {
    const events: GameEvent[] = [
      { type: "dice_rolled", playerId: "ai-pink", value: 3 },
      { type: "piece_captured", playerId: "ai-pink", victimId: "ai-blue", victimPieceIndex: 0, cell: 40 },
      { type: "third_six_penalty", playerId: "ai-purple", pieceIndex: 1 },
      { type: "game_finished", winner: "ai-green", ranking: ["ai-green"] },
    ];
    expect(events.map((e) => describeEvent(e, PLAYER_NAMES))).toEqual([
      "Brava saca un 3",
      "Brava captura una ficha de Chispa",
      "Tercer 6 de Don Ernesto: su última ficha vuelve a casa",
      "Fin de la partida: gana Abuela Pilar",
    ]);
    expect(events.map((e) => describeEvent(e, CHARACTER_NAMES))).toEqual(events.map((e) => describeEvent(e, PLAYER_NAMES)));
  });
});

describe("describeEvent para quien solo mira (you: null)", () => {
  it("el jugador humano en tercera persona, con el nombre que se le dé", () => {
    const names = { ...CHARACTER_NAMES, [H]: "Jugador" };
    const cases: [GameEvent, string][] = [
      [{ type: "dice_rolled", playerId: H, value: 3 }, "Jugador saca un 3"],
      [{ type: "piece_captured", playerId: "ai-pink", victimId: H, victimPieceIndex: 0, cell: 40 }, "Brava captura una ficha de Jugador"],
      [{ type: "piece_captured", playerId: H, victimId: "ai-blue", victimPieceIndex: 0, cell: 40 }, "Jugador captura una ficha de Chispa"],
      [{ type: "game_finished", winner: H, ranking: [H] }, "Fin de la partida: gana Jugador"],
      [{ type: "third_six_penalty", playerId: H, pieceIndex: 1 }, "Tercer 6 de Jugador: su última ficha vuelve a casa"],
    ];
    for (const [event, text] of cases) expect(describeEvent(event, names, { you: null })).toBe(text);
  });
});
