// Mensaje de bienvenida de las partidas «tú contra tres»: quién saluda, con qué frase y que cumple las normas de
// lenguaje del proyecto (las mismas comprobaciones que las frases del catálogo).
import { describe, expect, it } from "vitest";
import { COLORS, createGame } from "@/lib/engine";
import { CHARACTERS, CHARACTER_IDS } from "@/lib/game/characters";
import { HUMAN_ID, createHumanMatch } from "@/lib/game/match";
import { createSeededRandom } from "@/lib/game/ai";
import { detectCatchphrases } from "../catchphrases";
import type { Utterance } from "../director";
import { visibleMessages } from "../feed";
import { checkQuality, countSentences, hasDiscardedExpression } from "../llm/quality";
import { NewChatMessageSchema } from "../schemas";
import { validateChatText } from "../writer";
import { WELCOME_LINES, WELCOME_SEQ, WELCOME_VERSION, chooseWelcome } from "../welcome";

describe("bienvenida: quién y qué", () => {
  it.each(COLORS)("humano %s: saluda uno de los tres personajes que juegan, con una de sus frases, en la versión 1", (color) => {
    const state = createHumanMatch(color);
    const rivals = state.players.map((p) => p.id).filter((id) => id !== HUMAN_ID);
    expect(rivals).toHaveLength(3);
    const excluded = CHARACTERS.find((c) => c.color === color)!.id;
    const random = createSeededRandom(7);
    const speakers = new Set<string>();
    const texts = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const message = chooseWelcome(state, random)!;
      expect(NewChatMessageSchema.safeParse(message).success).toBe(true);
      expect(message).toMatchObject({ version: WELCOME_VERSION, seq: WELCOME_SEQ, trigger: "ambient", reply_to_seq: null, source: "local" });
      expect(rivals).toContain(message.character_id);
      expect(message.character_id).not.toBe(excluded);
      expect(WELCOME_LINES[message.character_id]).toContain(message.text);
      speakers.add(message.character_id);
      texts.add(message.text);
    }
    // Varía: los tres personajes y muchas frases distintas.
    expect(speakers.size).toBe(3);
    expect(texts.size).toBeGreaterThanOrEqual(10);
  });

  it("partidas entre personajes: saluda uno de los cuatro, al azar, con una de sus propias frases", () => {
    const state = createGame([...CHARACTER_IDS]);
    const random = createSeededRandom(11);
    const speakers = new Map<string, number>();
    for (let i = 0; i < 400; i++) {
      const message = chooseWelcome(state, random)!;
      expect(NewChatMessageSchema.safeParse(message).success).toBe(true);
      expect(message).toMatchObject({ version: WELCOME_VERSION, seq: WELCOME_SEQ, trigger: "ambient", reply_to_seq: null, source: "local" });
      expect(CHARACTER_IDS).toContain(message.character_id);
      expect(WELCOME_LINES[message.character_id]).toContain(message.text); // la frase es del personaje que habla
      speakers.set(message.character_id, (speakers.get(message.character_id) ?? 0) + 1);
    }
    // Los cuatro pueden saludar, con un reparto parecido (al azar uniforme).
    expect([...speakers.keys()].sort()).toEqual([...CHARACTER_IDS].sort());
    for (const n of speakers.values()) expect(n).toBeGreaterThan(60);
  });

  it("modo humano sin cambios: con el mismo azar elige exactamente igual que antes (entre los tres rivales)", () => {
    // Regla anterior: elegir con el primer número entre los personajes que juegan (en el orden del estado) y con el
    // segundo la frase. Se reproduce aquí a mano y se compara con `chooseWelcome`.
    for (const color of COLORS) {
      const state = createHumanMatch(color);
      const rivals = state.players.map((p) => p.id).filter((id) => id !== HUMAN_ID);
      for (const [a, b] of [[0, 0], [0.34, 0.5], [0.67, 0.99], [0.999, 0.26]]) {
        const values = [a, b];
        const message = chooseWelcome(state, () => values.shift()!)!;
        const speaker = rivals[Math.floor(a * 3)];
        expect(message.character_id).toBe(speaker);
        expect(message.text).toBe(WELCOME_LINES[speaker][Math.floor(b * WELCOME_LINES[speaker].length)]);
      }
    }
  });

  it("azar fuera de rango (1, negativo, NaN): sigue eligiendo un personaje y una frase válidos", () => {
    const state = createHumanMatch("pink");
    for (const r of [0, 0.999999, 1, -3, Number.NaN]) {
      const message = chooseWelcome(state, () => r)!;
      expect(WELCOME_LINES[message.character_id]).toContain(message.text);
    }
  });

  it("es visible desde el principio (versión 1, ya dibujada al abrir la partida)", () => {
    const message = { id: 1, gameId: "x", version: 1, seq: 0, characterId: "ai-blue", trigger: "ambient", replyToSeq: null, text: "¡Hola a todos!", source: "local", createdAt: "" };
    expect(visibleMessages([message as never], 1)).toHaveLength(1);
  });
});

describe("bienvenida: normas de lenguaje y personalidad", () => {
  const all = Object.entries(WELCOME_LINES).flatMap(([speaker, lines]) => lines.map((text) => ({ speaker, text })));

  it("cada personaje tiene al menos cuatro frases distintas, y ninguna repite la de otro", () => {
    for (const { id } of CHARACTERS) {
      expect(WELCOME_LINES[id]?.length ?? 0, id).toBeGreaterThanOrEqual(4);
      expect(new Set(WELCOME_LINES[id]).size).toBe(WELCOME_LINES[id].length);
    }
    expect(new Set(all.map((l) => l.text)).size).toBe(all.length);
  });

  it("pasan el validador de calidad del chat, sin expresiones retiradas ni coletillas, y son cortas", () => {
    for (const { speaker, text } of all) {
      const utterance = { speaker, kind: "ambient_ahead", trigger: "ambient", rival: null, replyTo: null, important: false } as Utterance;
      expect(checkQuality(text, { utterance, recent: [], replyToText: null, gameStatus: "playing", leader: null, last: null, winner: null }), `${speaker}: ${text}`).toBeNull();
      expect(validateChatText(text, []), text).toBe(text);
      expect(hasDiscardedExpression(text), text).toBe(false);
      expect(detectCatchphrases(speaker, text), text).toEqual([]);
      expect(countSentences(text), text).toBeLessThanOrEqual(2);
      expect(text.length, text).toBeLessThanOrEqual(80);
      // No afirman nada de la partida (posición, capturas, rachas) ni nombran a nadie.
      expect(text).not.toMatch(/ganando|perdiendo|comí|comido|racha|seis|Brava|Ernesto|Pilar|Chispa|abuela/i);
    }
  });

  it("personalidad: Brava y Chispa con exclamaciones; Don Ernesto de usted y sin exclamaciones ni tuteo; Pilar con «hijos» al grupo", () => {
    expect(WELCOME_LINES["ai-pink"].every((l) => l.startsWith("¡"))).toBe(true);
    expect(WELCOME_LINES["ai-blue"].every((l) => l.startsWith("¡"))).toBe(true);
    for (const l of WELCOME_LINES["ai-purple"]) {
      expect(l).not.toMatch(/[¡!]/);
      expect(l).not.toMatch(/(?<!\p{L})(tú|tu|tus|te|ti|contigo|eres|estás|tienes|vas|vosotros|os)(?!\p{L})/iu);
    }
    expect(WELCOME_LINES["ai-purple"].some((l) => /\b(les|jueguen)\b/i.test(l))).toBe(true);
    expect(WELCOME_LINES["ai-green"].filter((l) => /\bhijos\b/.test(l)).length).toBeGreaterThanOrEqual(3);
    expect(WELCOME_LINES["ai-green"].join(" ")).not.toMatch(/cariños|hijito|fichita/);
  });
});
