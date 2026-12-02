// Chat en las partidas «tú contra tres»: solo hablan los tres personajes que juegan, nunca el jugador humano;
// pueden dirigirse a él (de tú, sin «Tú» como nombre ni ids internos) y las partidas entre personajes no cambian.
import { describe, expect, it, vi } from "vitest";
import { COLORS, applyAction, createGame, type Color, type GameAction, type GameEvent, type GameState } from "@/lib/engine";
import { createSeededRandom, decideAction } from "@/lib/game/ai";
import { CHARACTERS, CHARACTER_IDS, LINE_KINDS_WITH_RIVAL, REPLY_LINE_KINDS } from "@/lib/game/characters";
import { HUMAN_ID, canHumanRoll, createHumanMatch, humanMovablePieces, isHumanTurn } from "@/lib/game/match";
import { CHAT_STORAGE } from "../config";
import { captureFacts, initialDirectorState, planChat, type Utterance } from "../director";
import { checkQuality } from "../llm/quality";
import type { DirectorState } from "../schemas";
import { processBatch } from "../service";
import type { ChatStore, QueuedMessage } from "../store";
import { createLocalWriter, renderLine, type ChatWriteRequest, type ChatWriter } from "../writer";

const NO_STORE = new Proxy({} as ChatStore, { get: () => () => Promise.reject(new Error("sin almacén")) });
const characterOf = (color: Color) => CHARACTERS.find((c) => c.color === color)!;
const INTERNAL_IDS = /\b(?:human|ai-[a-z]+)\b/;

interface Played {
  messages: QueuedMessage[];
  requests: ChatWriteRequest[];
  /** Peticiones que recibió el escritor principal (el «LLM» simulado). */
  primary: ChatWriteRequest[];
  errors: number;
  state: GameState;
}

/**
 * Partida completa (humano con una política sencilla y los personajes con su IA) por el procesador real del chat,
 * versión a versión, como hace el servidor. `primary`: un escritor principal distinto del local (el LLM) que
 * devuelve una frase válida y registra qué se le pide.
 */
async function play(state0: GameState, seed: number, { withPrimary = false } = {}): Promise<Played> {
  const random = createSeededRandom(seed);
  const chatRandom = createSeededRandom(seed + 1);
  const rollDie = () => 1 + Math.floor(random() * 6);
  const local = createLocalWriter(chatRandom);
  const requests: ChatWriteRequest[] = [];
  const primary: ChatWriteRequest[] = [];
  const recording: ChatWriter = { write: (r) => (requests.push(r), local.write(r)) };
  const llm: ChatWriter = {
    write: async (r) => {
      primary.push(r);
      return { text: `Comentario ${primary.length} del modelo.`, source: "llm" };
    },
  };
  let state = state0;
  let director: DirectorState = initialDirectorState();
  const messages: QueuedMessage[] = [];
  let errors = 0;
  for (let version = 2; state.status === "playing" && version < 6000; version++) {
    let action: GameAction;
    if (isHumanTurn(state)) {
      const movable = humanMovablePieces(state);
      action = canHumanRoll(state) ? { type: "roll", playerId: HUMAN_ID, value: rollDie() } : { type: "move", playerId: HUMAN_ID, pieceIndex: movable[Math.floor(random() * movable.length)] };
    } else {
      action = decideAction(state, rollDie, random);
    }
    const result = applyAction(state, action);
    if (!result.ok) throw new Error(result.error);
    state = result.state;
    const isVictory = result.events.some((e) => e.type === "player_finished" && e.place === 1);
    const out = await processBatch(
      { items: [{ version, events: result.events, state, isVictory, attempts: 1 }], lastVersion: version - 1, through: version, latest: version, messageCount: messages.length, directorState: director },
      { store: NO_STORE, writer: withPrimary ? llm : recording, fallbackWriter: recording, random: chatRandom, newToken: () => "t" },
    );
    if (out.error !== undefined) errors++;
    director = out.director;
    messages.push(...out.messages);
  }
  return { messages, requests: withPrimary ? [...primary, ...requests] : requests, primary, errors, state };
}

describe("director: quién habla", () => {
  it.each(COLORS)("humano con %s: solo hablan los tres personajes que juegan; nunca el humano ni el personaje excluido", async (color) => {
    const excluded = characterOf(color).id;
    const participants = CHARACTER_IDS.filter((id) => id !== excluded);
    const speakers = new Set<string>();
    let towardHuman = 0;
    for (const seed of [11, 12, 13]) {
      const { messages, requests, errors } = await play(createHumanMatch(color), seed * 97 + COLORS.indexOf(color));
      expect(errors).toBe(0); // ningún fallo, así que ningún reintento ni descarte
      for (const r of requests) {
        expect(r.utterance.speaker).not.toBe(HUMAN_ID);
        expect(participants).toContain(r.utterance.speaker);
        if (r.utterance.rival === HUMAN_ID) towardHuman++;
      }
      for (const m of messages) {
        expect(m.character_id).not.toBe(HUMAN_ID);
        expect(m.character_id).toMatch(CHAT_STORAGE.characterIdPattern); // lo que admite game_messages
        expect(participants).toContain(m.character_id);
        expect(m.text).not.toMatch(INTERNAL_IDS);
        expect(m.text).not.toMatch(/\bTú\b/); // nunca «Tú» como si fuera un nombre
        expect(m.text).not.toContain(characterOf(color).name); // el personaje que no juega no aparece
        speakers.add(m.character_id);
      }
    }
    expect([...speakers].sort()).toEqual([...participants].sort());
    expect(towardHuman).toBeGreaterThan(0); // los personajes también se dirigen al humano
  });

  it("si gana el humano, uno de los personajes le felicita (la victoria siempre tiene comentario)", () => {
    const state = createHumanMatch("green");
    const events: GameEvent[] = [{ type: "player_finished", playerId: HUMAN_ID, place: 1 }];
    for (let seed = 1; seed <= 40; seed++) {
      const { utterances } = planChat({ version: 500, events, state: { ...state, ranking: [HUMAN_ID] }, messageCount: 10, director: initialDirectorState() }, createSeededRandom(seed));
      expect(utterances).toHaveLength(1);
      const [u] = utterances;
      expect(u).toMatchObject({ kind: "victory_reply", trigger: "victory", rival: HUMAN_ID, replyTo: null });
      expect(["ai-pink", "ai-purple", "ai-blue"]).toContain(u.speaker);
    }
  });

  it("captura entre el humano y un personaje: habla solo el personaje y no hay réplica del humano", () => {
    const state = createHumanMatch("pink");
    for (const [by, victim, kind] of [[HUMAN_ID, "ai-blue", "capture_lament"], ["ai-blue", HUMAN_ID, "capture_boast"]] as const) {
      for (let seed = 1; seed <= 60; seed++) {
        const events: GameEvent[] = [{ type: "piece_captured", playerId: by, victimId: victim, victimPieceIndex: 0, cell: 40 }];
        // Versión 101: no toca valorar un comentario de ambiente (cada 10), solo la captura.
        const { utterances } = planChat({ version: 101, events, state, messageCount: 0, director: initialDirectorState() }, createSeededRandom(seed));
        expect(utterances.length).toBeLessThanOrEqual(1);
        for (const u of utterances) expect(u).toMatchObject({ speaker: "ai-blue", kind, rival: HUMAN_ID });
      }
    }
  });

  it("tercer seis, meta, puesto y barreras del humano: nunca habla él", () => {
    const state = createHumanMatch("pink");
    const cases: GameEvent[][] = [
      [{ type: "third_six_penalty", playerId: HUMAN_ID, pieceIndex: 0 }],
      [{ type: "piece_reached_goal", playerId: HUMAN_ID, pieceIndex: 0 }],
      [{ type: "player_finished", playerId: HUMAN_ID, place: 2 }],
    ];
    for (const events of cases) {
      for (let seed = 1; seed <= 40; seed++) {
        const { utterances } = planChat({ version: 100, events, state: { ...state, ranking: ["ai-blue"] }, messageCount: 0, director: initialDirectorState() }, createSeededRandom(seed));
        for (const u of utterances) expect(u.speaker).not.toBe(HUMAN_ID);
      }
    }
  });

  it("partidas entre personajes: el mismo plan que antes (los cuatro hablan, con réplicas)", async () => {
    const { messages, errors } = await play(createGame([...CHARACTER_IDS]), 4242);
    expect(errors).toBe(0);
    expect(new Set(messages.map((m) => m.character_id))).toEqual(new Set(CHARACTER_IDS));
    expect(messages.some((m) => m.reply_to_seq !== null)).toBe(true);
  });
});

describe("escritores: local y LLM en las partidas humanas", () => {
  it("lo dirigido al humano lo escribe el escritor local (sin llamar al LLM); entre personajes, el LLM como siempre", async () => {
    const { messages, primary, errors } = await play(createHumanMatch("purple"), 777, { withPrimary: true });
    expect(errors).toBe(0);
    expect(primary.length).toBeGreaterThan(0); // el LLM sigue escribiendo en la partida
    for (const r of primary) {
      expect(r.utterance.speaker).not.toBe(HUMAN_ID);
      expect(r.utterance.rival).not.toBe(HUMAN_ID);
    }
    expect(messages.some((m) => m.source === "llm")).toBe(true);
    expect(messages.some((m) => m.source === "local")).toBe(true);
  });

  it("defensa en el servicio: una intervención del humano nunca llega a escribirse ni a guardarse", async () => {
    // Plan forzado (como si el director se equivocara): mensaje del humano y réplica a ese mensaje.
    const spy = vi.fn(async () => ({ text: "¡Hola!", source: "local" as const }));
    const writer: ChatWriter = { write: spy };
    const director = await import("../director");
    const original = director.planChat;
    const plan = vi.spyOn(director, "planChat").mockImplementation((situation, random) => {
      const { director: next } = original(situation, random);
      const utterances: Utterance[] = [
        { speaker: HUMAN_ID, kind: "capture_boast", trigger: "capture", rival: "ai-blue", replyTo: null, important: true },
        { speaker: "ai-blue", kind: "capture_lament", trigger: "capture", rival: HUMAN_ID, replyTo: 0, important: true },
      ];
      return { utterances, director: next };
    });
    const state = createHumanMatch("pink");
    const out = await processBatch(
      { items: [{ version: 5, events: [], state, isVictory: false, attempts: 1 }], lastVersion: 4, through: 5, latest: 5, messageCount: 0, directorState: initialDirectorState() },
      { store: NO_STORE, writer, fallbackWriter: writer, random: createSeededRandom(1), newToken: () => "t" },
    );
    expect(plan).toHaveBeenCalledTimes(1); // el plan forzado llegó de verdad al servicio
    plan.mockRestore();
    expect(out.error).toBeUndefined();
    expect(out.messages).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("frases dirigidas al humano", () => {
  const cap = (v: number, by: string, victim: string) => ({ v, by, victim });

  it("se le habla de tú: el vocativo desaparece, sin «Tú» como nombre, sin ids y sin apelativos con género", () => {
    const u = { rival: HUMAN_ID, streak: { count: 2, consecutive: true } } satisfies Pick<Utterance, "rival" | "streak">;
    let usable = 0;
    for (const c of CHARACTERS) {
      for (const kind of LINE_KINDS_WITH_RIVAL) {
        const lines = [...c.chat.lines[kind], ...(REPLY_LINE_KINDS.has(kind) ? (c.chat.replies[kind] ?? []) : [])];
        const rendered = lines.map((line) => renderLine(line, u)).filter((t): t is string => t !== null);
        // Cada personaje tiene frases para hablar con el humano en cada situación.
        expect(rendered.length, `${c.name}/${kind}`).toBeGreaterThan(0);
        for (const text of rendered) {
          usable++;
          expect(text).not.toMatch(/\{rival\}|\bTú\b|human|ai-/);
          expect(text).not.toMatch(/^\s*[,.]|,\s*[,.!?]|\s{2,}/); // sin restos del vocativo
          expect(text).not.toMatch(/(?<![\p{L}])(?:hij[oa]|guap[oa]|querid[oa]|niñ[oa]|maj[oa]|campe[oó]na?)(?![\p{L}])/iu);
        }
      }
    }
    expect(usable).toBeGreaterThan(200);
    // Ejemplos.
    expect(renderLine("¡Te comí, {rival}! A casa.", { rival: HUMAN_ID })).toBe("¡Te comí! A casa.");
    expect(renderLine("{rival}, cariño, pierdes el turno.", { rival: HUMAN_ID })).toBe("Cariño, pierdes el turno.");
    expect(renderLine("¡Venga, {rival}, abre ya!", { rival: HUMAN_ID })).toBe("¡Venga, abre ya!");
    expect(renderLine("{rival} va muy rápido.", { rival: HUMAN_ID })).toBeNull(); // tercera persona: otra frase
    // Con un personaje de rival, igual que siempre.
    expect(renderLine("¡Te comí, {rival}! A casa.", { rival: "ai-blue" })).toBe("¡Te comí, Chispa! A casa.");
  });

  it("las capturas, rachas y victorias dirigidas al humano pasan el validador (usted de Don Ernesto, expresiones prohibidas…)", () => {
    const others = (a: string, b: string) => CHARACTER_IDS.filter((id) => id !== a && id !== b);
    let checked = 0;
    for (const c of CHARACTERS) {
      const cases: Utterance[] = [];
      for (const kind of ["capture_boast", "capture_lament"] as const) {
        const [by, victim] = kind === "capture_boast" ? [c.id, HUMAN_ID] : [HUMAN_ID, c.id];
        cases.push({ speaker: c.id, kind, rival: HUMAN_ID, trigger: "capture", replyTo: null, important: true, captures: captureFacts([cap(10, by, victim)], 10, by, victim, c.id) });
      }
      for (const kind of ["streak_boast", "streak_lament"] as const) {
        const [by, victim] = kind === "streak_boast" ? [c.id, HUMAN_ID] : [HUMAN_ID, c.id];
        const [x, y] = others(by, victim);
        const log = [cap(10, by, victim), cap(11, x, y), cap(12, by, victim), cap(13, by, victim)];
        const trigger = kind === "streak_boast" ? "capture_streak" : "bad_streak";
        cases.push({ speaker: c.id, kind, rival: HUMAN_ID, trigger, replyTo: null, important: true, streak: { count: 3, consecutive: false }, captures: captureFacts(log, 13, by, victim, c.id) });
      }
      cases.push({ speaker: c.id, kind: "victory_reply", rival: HUMAN_ID, trigger: "victory", replyTo: null, important: true });
      for (const u of cases) {
        for (const line of c.chat.lines[u.kind]) {
          const text = renderLine(line, u);
          if (text === null) continue;
          const request: ChatWriteRequest = { utterance: u, recent: [], replyToText: null, ...(u.kind === "victory_reply" ? { winner: HUMAN_ID } : {}) };
          expect(checkQuality(text, request), `${c.name}/${u.kind}: ${text}`).toBeNull();
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(90); // 97 frases (capturas, rachas y felicitaciones de los cuatro)
  });

  it("el escritor local con el humano de rival: frase válida y en segunda persona", async () => {
    const writer = createLocalWriter(createSeededRandom(3));
    for (const c of CHARACTERS) {
      const written = await writer.write({ utterance: { speaker: c.id, kind: "capture_boast", rival: HUMAN_ID, trigger: "capture", replyTo: null, important: true }, recent: [], replyToText: null });
      expect(written?.text, c.name).toBeTruthy();
      expect(written!.text).not.toMatch(/\bTú\b|human|ai-/);
    }
  });
});
