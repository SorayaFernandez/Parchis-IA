// Escritura del texto de cada intervención decidida por el director.
// `ChatWriter` es el punto de extensión de la fase 8.2b: un escritor con LLM implementará la misma
// interfaz (y usará `createLocalWriter` como reserva). El director y la persistencia no cambian.

import type { GameState, PlayerId } from "@/lib/engine";
import { CHARACTER_NAMES, getCharacter } from "@/lib/game/characters";
import { isHumanPlayer } from "@/lib/game/match";
import { CHAT_LIMITS } from "./config";
import type { Random, Utterance } from "./director";
import type { ChatSource } from "./schemas";
import { detectCatchphrases } from "./catchphrases";
import { unbackedPositionClaim, unbackedWinClaim } from "./positionClaims";

export interface RecentText {
  speaker: PlayerId;
  text: string;
}

export interface ChatWriteRequest {
  utterance: Utterance;
  /** Textos recientes de la partida (incluidos los ya escritos en esta misma versión). */
  recent: readonly RecentText[];
  /** Texto del mensaje al que responde, si es una réplica. */
  replyToText: string | null;
  /**
   * Frases que ya ha usado este personaje en la partida (`tipo:índice`, de la más antigua a la más
   * reciente). El escritor local agota las de un tipo antes de repetir ninguna.
   */
  usedLines?: readonly string[];
  /**
   * Coletillas que este personaje ya ha publicado en la partida (índices en `character.catchphrases`,
   * del registro del director). El validador del LLM las rechaza; el escritor local las evita si puede.
   */
  usedCatchphrases?: readonly number[];
  /**
   * Se aborta cuando vence el tiempo de la llamada: un escritor con red (LLM) debe pasarlo a su
   * petición HTTP para cancelarla. Su resultado tardío se ignora.
   */
  signal?: AbortSignal;
  /** Tiempo máximo de esta llamada (ms), ya ajustado a lo que queda de reserva. */
  timeoutMs?: number;
  /**
   * Estado real de la partida en esta versión (`state.status` de la cola, validado). Sin él (estado no
   * válido, victoria en modo mínimo) no se sabe si la partida sigue: el validador no concluye nada.
   */
  gameStatus?: GameState["status"];
  /**
   * Quién va ganando según los datos reales (`gameLeader`: el primero en solitario por progreso mientras
   * nadie ha terminado), o `null` si nadie. Sin él (estado no válido) no se sabe. Solo con él puede el
   * validador aceptar un «voy ganando».
   */
  leader?: PlayerId | null;
  /**
   * Quién va perdiendo según los datos reales (`gameLast`: el último en solitario por progreso entre
   * quienes siguen jugando), o `null` si no se puede saber. Sin él (estado no válido) no se sabe. Solo con
   * él puede afirmarse «voy perdiendo» (ver `positionClaims.ts`).
   */
  last?: PlayerId | null;
  /**
   * Quién ha ganado la partida según los datos reales (`state.ranking[0]`), o `null` si todavía no ha ganado
   * nadie. Sin él (estado no válido) no se sabe. Solo con él puede decirse que un rival gana fuera de la
   * réplica a su victoria (ver `unbackedWinClaim` en `positionClaims.ts`).
   */
  winner?: PlayerId | null;
}

export interface WrittenText {
  text: string;
  source: ChatSource;
  /** Frase del catálogo usada (`tipo:índice`), para que el director la recuerde por personaje. */
  lineId?: string;
}

export interface ChatWriter {
  /** Texto de la intervención, o `null` para no decir nada. Nunca debe lanzar por un fallo esperable. */
  write(request: ChatWriteRequest): Promise<WrittenText | null>;
}

const nameOf = (id: PlayerId) => CHARACTER_NAMES[id] ?? id;

/**
 * Apelativos con género: con el jugador humano (no se sabe si es él o ella) no se usa ninguna frase que los lleve.
 * «cariño», «hijos» y los neutros sí valen.
 */
const GENDERED_WORDS =
  /(?<![\p{L}])(?:hij[oa]|hijit[oa]|niñ[oa]|niñit[oa]|guap[oa]|maj[oa]|chiquill[oa]|querid[oa]|chaval[a]?|campe[oó]na?|rey|reina|lanzad[oa]|perdid[oa]|confiad[oa]|list[oa])(?![\p{L}])/iu;

/**
 * `{rival}` cuando el rival es el jugador humano (modo «tú contra tres»). Se le habla de tú, como en la mesa: el
 * nombre del rival en vocativo desaparece («¡Te comí, {rival}! A casa.» → «¡Te comí! A casa.»; «{rival}, cariño,
 * pierdes el turno.» → «Cariño, pierdes el turno.»). Nunca se escribe «Tú» como si fuera un nombre ni el id interno.
 * Si la frase lo nombra de otra forma (en tercera persona: «{rival} va muy rápido») o lleva un apelativo con
 * género, `null`: el escritor elige otra frase del mismo tipo (o calla).
 */
export function addressHuman(template: string): string | null {
  const text = template
    // «…, {rival}, …» → «…, …»
    .replace(/,\s*\{rival\},\s*/g, ", ")
    // «…, {rival}!» / «…, {rival}.» / «…, {rival}?» / «…, {rival}…» / final → sin el vocativo
    .replace(/,\s*\{rival\}(?=\s*(?:[.!?…:;]|$))/g, "")
    // Al principio (o tras «¡», «¿» o el final de otra frase): «{rival}, te has pasado» → «Te has pasado»
    .replace(/(^|[¡¿]|[.!?…]\s+)\{rival\},\s*(\p{L})/gu, (_, before: string, letter: string) => `${before}${letter.toUpperCase()}`);
  if (text.includes("{rival}")) return null;
  return text.replace(/\s{2,}/g, " ").trim();
}

const NUMBER_WORDS = ["cero", "una", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez"];

/** Número en palabras para las frases ("dos", "tres"…; en cifras a partir de 11). */
export const countWord = (n: number) => NUMBER_WORDS[n] ?? String(n);

/**
 * Rellena una frase. Marcadores:
 * - `{rival}`: nombre del otro personaje; si es el jugador humano, se le habla de tú (ver `addressHuman`).
 * - `{count}` / `{Count}`: número real de capturas de la racha, en palabras (con mayúscula inicial).
 * - `{ritmo}`: "seguidas" si lo fueron todas; si no, "en poco tiempo".
 * Devuelve `null` si a la frase le falta algún dato (no se inventa nada).
 */
export function renderLine(template: string, utterance: Pick<Utterance, "rival" | "streak">): string | null {
  let text = template;
  if (text.includes("{rival}")) {
    if (!utterance.rival) return null;
    if (isHumanPlayer(utterance.rival)) {
      const addressed = addressHuman(text);
      if (addressed === null) return null;
      text = addressed;
    } else {
      text = text.replaceAll("{rival}", nameOf(utterance.rival));
    }
  }
  if (/\{(count|Count|ritmo)\}/.test(text)) {
    if (!utterance.streak) return null;
    const word = countWord(utterance.streak.count);
    text = text
      .replaceAll("{Count}", word.charAt(0).toUpperCase() + word.slice(1))
      .replaceAll("{count}", word)
      .replaceAll("{ritmo}", utterance.streak.consecutive ? "seguidas" : "en poco tiempo");
  }
  // Con el jugador humano de rival, nada de apelativos con género (no se sabe si es él o ella).
  if (utterance.rival && isHumanPlayer(utterance.rival) && GENDERED_WORDS.test(text)) return null;
  return text;
}

/** Minúsculas, sin tildes ni signos, espacios simples. */
function basic(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9ñ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Nombres de los personajes ya normalizados, de más largo a más corto. */
const NAMES = Object.values(CHARACTER_NAMES)
  .map(basic)
  .sort((a, b) => b.length - a.length);

/**
 * Texto normalizado para comparar: además, sin nombres de personajes (la misma frase dirigida a
 * otro rival cuenta como repetida).
 */
function normalize(text: string): string {
  let t = ` ${basic(text)} `;
  for (const name of NAMES) t = t.replaceAll(` ${name} `, " ");
  return t.replace(/\s+/g, " ").trim();
}

function trigrams(text: string): Set<string> {
  const t = ` ${normalize(text)} `;
  const grams = new Set<string>();
  for (let i = 0; i + 3 <= t.length; i++) grams.add(t.slice(i, i + 3));
  return grams;
}

/** Similitud de Jaccard entre los trigramas de dos textos (0 = nada en común, 1 = iguales). */
export function similarity(a: string, b: string): number {
  const ga = trigrams(a);
  const gb = trigrams(b);
  if (ga.size === 0 && gb.size === 0) return 1;
  let common = 0;
  for (const g of ga) if (gb.has(g)) common++;
  return common / (ga.size + gb.size - common);
}

export const isRepeated = (text: string, recent: readonly RecentText[]) =>
  recent.some((r) => similarity(text, r.text) >= CHAT_LIMITS.maxSimilarity);

/**
 * Validación común para cualquier escritor (local o LLM): espacios normalizados, longitud y sin
 * repetir textos recientes. Devuelve el texto limpio o `null`.
 */
export function validateChatText(text: string, recent: readonly RecentText[]): string | null {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length === 0 || clean.length > CHAT_LIMITS.maxTextLength) return null;
  if (/[{}<>]/.test(clean)) return null; // plantillas sin rellenar o marcado
  if (isRepeated(clean, recent)) return null;
  return clean;
}

/**
 * Escritor con las frases locales de cada personaje (sin coste ni red).
 * Entre las frases válidas (con sus datos y sin parecerse a los textos recientes de la partida),
 * prefiere las que no contienen coletillas ya publicadas por el personaje y, entre ellas, elige al azar
 * una que aún no haya usado; si ya las usó todas, la usada hace más tiempo.
 */
export function createLocalWriter(random: Random): ChatWriter {
  return {
    async write(request) {
      const { utterance, recent, usedLines = [], usedCatchphrases = [] } = request;
      // Una réplica contesta con las frases de réplica de su tipo, si las hay («Sí, te comí la ficha»), en
      // lugar de repetir lo que acaba de decir el otro con otras palabras. Si ninguna vale, las de siempre.
      const chat = getCharacter(utterance.speaker)?.chat;
      const replyLines = utterance.replyTo !== null ? (chat?.replies[utterance.kind] ?? []) : [];
      const lines = chat?.lines[utterance.kind] ?? [];
      // Además de tener sus datos y no repetirse, la frase no puede afirmar una posición que la clasificación
      // real no respalda («Voy perdiendo» solo si quien habla va el último; ver `positionClaims.ts`).
      const usable = (o: { id: string; text: string | null }): o is { id: string; text: string } =>
        o.text !== null &&
        validateChatText(o.text, recent) === o.text &&
        unbackedPositionClaim(o.text, request) === null &&
        unbackedWinClaim(o.text, request) === null;
      const replies = replyLines.map((line, index) => ({ id: `reply:${utterance.kind}:${index}`, text: renderLine(line, utterance) })).filter(usable);
      const valid =
        replies.length > 0 ? replies : lines.map((line, index) => ({ id: `${utterance.kind}:${index}`, text: renderLine(line, utterance) })).filter(usable);
      if (valid.length === 0) return null;
      // Preferencia (no prohibición): frases sin coletillas que este personaje ya haya publicado. Si
      // todas las válidas las tienen, se usan igualmente: el escritor local nunca se queda sin frase
      // por esto (es la reserva del LLM y la garantía de la victoria).
      const withoutUsed = valid.filter((o) => !detectCatchphrases(utterance.speaker, o.text).some((i) => usedCatchphrases.includes(i)));
      const options = withoutUsed.length > 0 ? withoutUsed : valid;

      const fresh = options.filter((o) => !usedLines.includes(o.id));
      let pool = fresh;
      if (pool.length === 0) {
        const oldest = Math.min(...options.map((o) => usedLines.lastIndexOf(o.id)));
        pool = options.filter((o) => usedLines.lastIndexOf(o.id) === oldest);
      }
      const r = random();
      const index = Number.isFinite(r) ? Math.min(pool.length - 1, Math.max(0, Math.floor(r * pool.length))) : 0;
      return { text: pool[index].text, source: "local", lineId: pool[index].id };
    },
  };
}
