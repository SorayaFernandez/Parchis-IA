// /partida/[id] con jugador humano: jugador (asiento verificado en el servidor) frente a espectador, dado,
// fichas seleccionables y partidas entre personajes sin cambios. HTML con react-dom/server (como GameScreen.test).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { applyAction, createGame, type GameState } from "@/lib/engine";
import type { GameResponse } from "@/lib/game/api";
import { CHARACTER_IDS } from "@/lib/game/characters";
import { HUMAN_ID, createHumanMatch } from "@/lib/game/match";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));

const { GameScreen } = await import("../GameScreen");
const { PlayVsAiView } = await import("@/components/home/PlayVsAi");

const ID = "3f39156e-12ec-4bd0-86af-58a5ccf8cd66";
const game = (state: GameState, extra: Partial<GameResponse> = {}): GameResponse => ({
  id: ID, version: 1, status: state.status, winner: state.winner, state, lastAction: null, lastEvents: [],
  createdAt: "2026-11-11T00:00:00+00:00", updatedAt: "2026-11-11T00:57:44.700837+00:00", finishedAt: null, ...extra,
});
const render = (g: GameResponse, seated: boolean) => renderToStaticMarkup(<GameScreen result={{ kind: "ok", game: g }} seated={seated} />);
const svgOf = (html: string) => html.slice(html.indexOf("<svg"), html.indexOf("</svg>"));
const rollButton = (html: string) => /<button[^>]*>Lanzar dado<\/button>/.exec(html)?.[0] ?? null;
/** El atributo `disabled` (no las clases `disabled:` de Tailwind). */
const isDisabled = (tag: string | null) => tag !== null && /\sdisabled(=""|(?=[\s>]))/.test(tag.slice(0, tag.indexOf(">") + 1));
const buttonWith = (html: string, text: string) => new RegExp(`<button[^>]*>${text}</button>`).exec(html)?.[0] ?? null;

/** El humano (rosa) con dos fichas fuera, tras sacar un 4: dos jugadas legales. */
function twoOptions(): GameState {
  const state = createHumanMatch("pink");
  const human = state.players.find((p) => p.id === HUMAN_ID)!;
  human.pieces[0] = { state: "track", steps: 3, arrivalOrder: 1 };
  human.pieces[1] = { state: "track", steps: 10, arrivalOrder: 2 };
  const result = applyAction(state, { type: "roll", playerId: HUMAN_ID, value: 4 });
  if (!result.ok) throw new Error(result.error);
  return result.state;
}

describe("/partida/[id] con jugador humano", () => {
  it("con asiento y su turno: modo jugador, «Tu turno» y el dado activo", () => {
    const html = render(game(createHumanMatch("pink")), true);
    expect(html).toContain('data-player-role="player"');
    expect(html).toContain("Juegas con");
    expect(html).toContain("Tu turno");
    expect(html).toContain("Tu turno: lanza el dado");
    expect(rollButton(html)).not.toBeNull();
    expect(isDisabled(rollButton(html))).toBe(false);
    expect(html).not.toMatch(/\bTú (saca|mueve|captura|lleva|puede|tira)\b/);
  });

  it("sin asiento (o asiento de otra partida, que el servidor no reconoce): solo mirar, sin dado ni fichas pulsables", () => {
    const html = render(game(createHumanMatch("pink")), false);
    expect(html).toContain('data-player-role="spectator"');
    expect(html).toContain("Modo espectador");
    // El panel del dado dice de quién es el turno y qué toca, en tercera persona (no «Estás viendo la partida»).
    expect(html).toContain("Jugador puede lanzar el dado");
    expect(html).not.toContain("Estás viendo la partida");
    expect(rollButton(html)).toBeNull();
    expect(svgOf(html)).not.toContain('role="button"');
  });

  it("turno de una IA: el dado está desactivado y no hay fichas pulsables", () => {
    const html = render(game(createHumanMatch("blue")), true); // empieza Brava
    expect(html).toContain("Turno de Brava");
    expect(isDisabled(rollButton(html))).toBe(true);
    expect(svgOf(html)).not.toContain('role="button"');
  });

  it("con varias jugadas: solo sus fichas legales son botones en el tablero, sin botones «Ficha N», y no se puede lanzar", () => {
    const html = render(game(twoOptions(), { version: 2 }), true);
    const svg = svgOf(html);
    expect(svg.match(/role="button"/g)).toHaveLength(2);
    expect(svg).toContain('aria-label="Mover la ficha 1 rosa');
    expect(svg).toContain('aria-label="Mover la ficha 2 rosa');
    expect(svg).not.toMatch(/aria-label="Mover la ficha \d (morado|verde|azul)/);
    // Ya no hay botones «Ficha N» en el panel: se elige pulsando la ficha en el tablero.
    for (const n of [1, 2, 3, 4]) expect(buttonWith(html, `Ficha ${n}`)).toBeNull();
    expect(html).not.toMatch(/<button[^>]*aria-label="Mover la ficha/);
    // Las fichas pulsables del tablero siguen siendo accesibles: botón, foco con el teclado y nombre.
    for (const tag of svg.match(/<g[^>]*role="button"[^>]*>/g)!) {
      expect(tag).toContain('tabindex="0"');
      expect(tag).toMatch(/aria-label="Mover la ficha \d rosa/);
    }
    expect(html).toContain("Elige qué ficha mueves");
    expect(isDisabled(rollButton(html))).toBe(true); // el dado, desactivado: toca mover
  });

  it("terminada: sin acciones, con el resultado en segunda persona y la opción de jugar otra", () => {
    const state: GameState = { ...createHumanMatch("pink"), status: "finished", winner: HUMAN_ID, ranking: [HUMAN_ID, "ai-blue", "ai-purple", "ai-green"] };
    const html = render(game(state, { finishedAt: "2026-11-11T01:00:00+00:00" }), true);
    expect(html).toContain("¡Has ganado!");
    expect(html).toContain("Jugar otra partida");
    expect(html).toContain('href="/#jugar"');
    expect(rollButton(html)).toBeNull();
    expect(svgOf(html)).not.toContain('role="button"');
  });

  it("partida entre personajes: la interfaz de siempre (sin controles, sin fichas pulsables, sin «Tu turno»)", () => {
    const html = render(game(createGame([...CHARACTER_IDS])), true);
    expect(html).not.toContain("data-player-role");
    expect(html).not.toContain("Lanzar dado");
    expect(html).not.toContain("Tu turno");
    expect(html).not.toContain("Modo espectador");
    expect(svgOf(html)).not.toContain('role="button"');
    expect(html).toContain("Turno de");
  });
});

describe("una sola ficha legal: se elige en el tablero", () => {
  /** El humano (rosa) con una sola ficha fuera, tras sacar un 4: una única jugada legal (la ficha 0). */
  function oneOption(): GameState {
    const state = createHumanMatch("pink");
    state.players.find((p) => p.id === HUMAN_ID)!.pieces[0] = { state: "track", steps: 3, arrivalOrder: 1 };
    const result = applyAction(state, { type: "roll", playerId: HUMAN_ID, value: 4 });
    if (!result.ok) throw new Error(result.error);
    return result.state;
  }

  it("con asiento: la única ficha legal es pulsable, el resto no, y el panel pide pulsarla", () => {
    const html = render(game(oneOption(), { version: 2 }), true);
    const svg = svgOf(html);
    const buttons = svg.match(/<g[^>]*role="button"[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toContain('tabindex="0"');
    expect(buttons[0]).toMatch(/aria-label="Mover la ficha 1 rosa/);
    expect(html).toContain("Solo puedes mover una ficha: púlsala en el tablero");
    expect(isDisabled(rollButton(html))).toBe(true);
  });

  it("al pulsarla (clic o teclado), se pide mover exactamente esa ficha; sin pulsar, nada", async () => {
    const { ParchisBoard } = await import("@/components/board/ParchisBoard");
    const state = oneOption();
    const onSelectPiece = vi.fn();
    // ParchisBoard no usa hooks: se puede llamar directamente y recorrer sus fichas.
    const tree = ParchisBoard({ state, selectablePieces: [0], selectablePlayerId: HUMAN_ID, onSelectPiece });
    const pieces: { props: { piece: { playerId: string; pieceIndex: number }; onSelect?: () => void } }[] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach(walk);
      const el = node as { props?: { piece?: unknown; children?: unknown } };
      if (el.props?.piece) pieces.push(el as never);
      walk(el.props?.children);
    };
    walk(tree);
    const selectable = pieces.filter((p) => p.props.onSelect);
    expect(selectable).toHaveLength(1);
    expect(selectable[0].props.piece).toMatchObject({ playerId: HUMAN_ID, pieceIndex: 0 });
    expect(onSelectPiece).not.toHaveBeenCalled();
    selectable[0].props.onSelect!();
    expect(onSelectPiece).toHaveBeenCalledExactlyOnceWith(0);
  });
});

describe("portada: elegir color para jugar contra la IA", () => {
  const noop = () => {};
  it("ofrece los cuatro colores con el personaje al que sustituyes; el elegido se marca y da nombre al botón", () => {
    for (const [color, name, label] of [["pink", "Brava", "rosa"], ["purple", "Don Ernesto", "morado"], ["green", "Abuela Pilar", "verde"], ["blue", "Chispa", "azul"]] as const) {
      const html = renderToStaticMarkup(<PlayVsAiView enabled state={{ kind: "idle" }} color={color} onColor={noop} onPlay={noop} />);
      const radios = [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map((m) => m[0]);
      expect(radios).toHaveLength(4);
      expect(radios.filter((r) => r.includes("checked"))).toEqual([expect.stringContaining(`value="${color}"`)]);
      expect(html).toContain(`Sustituyes a ${name}`);
      expect(isDisabled(buttonWith(html, `Jugar con ${label}`))).toBe(false);
    }
  });

  it("sin el modo configurado: no se puede crear (todo desactivado) y se explica sin detalles internos", () => {
    const html = renderToStaticMarkup(<PlayVsAiView enabled={false} state={{ kind: "idle" }} color="green" onColor={noop} onPlay={noop} />);
    expect(isDisabled(/<fieldset[^>]*>/.exec(html)![0])).toBe(true);
    expect(isDisabled(buttonWith(html, "Jugar con verde"))).toBe(true);
    expect(html).toContain("Ahora mismo no se puede jugar contra la IA");
    expect(html).not.toMatch(/GAME_SEAT_SECRET|cookie|secreto/i);
  });

  it("creando: sin dobles clics; con error, el mensaje y «Reintentar»", () => {
    const creating = renderToStaticMarkup(<PlayVsAiView enabled state={{ kind: "creating" }} color="pink" onColor={noop} onPlay={noop} />);
    const button = buttonWith(creating, "Creando partida…");
    expect(isDisabled(button)).toBe(true);
    expect(button).toContain('aria-busy="true"');
    const error = renderToStaticMarkup(<PlayVsAiView enabled state={{ kind: "error", message: "No se ha podido crear la partida." }} color="pink" onColor={noop} onPlay={noop} />);
    expect(error).toContain('role="alert"');
    expect(error).toContain("Reintentar");
  });
});

describe("/partida/[id]: textos del jugador frente a los de quien mira", () => {
  /** El humano (rosa) acaba de sacar un 3 sin poder mover: le toca a Chispa (azul). */
  function afterHumanRoll(): GameResponse {
    const state = createHumanMatch("pink");
    const result = applyAction(state, { type: "roll", playerId: HUMAN_ID, value: 3 });
    if (!result.ok) throw new Error(result.error);
    return game(result.state, { version: 2, lastAction: { type: "roll", playerId: HUMAN_ID, value: 3 }, lastEvents: result.events });
  }

  it("jugador con asiento: segunda persona y su color", () => {
    const html = render(afterHumanRoll(), true);
    expect(html).toContain("Has sacado un 3");
    expect(html).toContain("No puedes mover con un 3");
    expect(html).toContain("Tiras el dado");
    expect(html).toContain("Juegas con");
    expect(html).toContain(">Tú<"); // en el panel de jugadores
    expect(html).not.toMatch(/Jugador (saca|tira|no puede)/);
    const yourTurn = render(game(createHumanMatch("pink")), true);
    expect(yourTurn).toContain("Tu turno");
    expect(yourTurn).toContain("Tu turno: lanza el dado"); // el panel del dado, con lo que le toca
  });

  it("espectador de una partida humana: tercera persona, el turno y la fase reales, sin controles", () => {
    const html = render(afterHumanRoll(), false);
    expect(html).toContain("Jugador saca un 3");
    expect(html).toContain("Jugador no puede mover con un 3");
    expect(html).toContain("Jugador tira el dado");
    expect(html).toContain("Turno de");
    expect(html).toContain("Chispa puede lanzar el dado"); // la fase del personaje en turno
    expect(html).toContain(">Jugador<");
    expect(html).not.toMatch(/Has sacado|No puedes|Tiras el dado|Tu turno|¡Has ganado!|>Tú</);
    expect(rollButton(html)).toBeNull();
    expect(buttonWith(html, "Ficha 1")).toBeNull();
    expect(svgOf(html)).not.toContain('role="button"');

    const humanTurn = render(game(createHumanMatch("pink")), false);
    expect(humanTurn).not.toContain("Tu turno");
    expect(humanTurn).toMatch(/Turno de\s*(<!-- -->)?\s*<span[^>]*>Jugador<\/span>/);

    const won: GameState = { ...createHumanMatch("pink"), status: "finished", winner: HUMAN_ID, ranking: [HUMAN_ID, "ai-blue", "ai-purple", "ai-green"] };
    const end = render(game(won, { finishedAt: "2026-11-11T01:00:00+00:00" }), false);
    expect(end).not.toContain("¡Has ganado!");
    expect(end).toMatch(/Gana\s*(<!-- -->)?\s*<span[^>]*>Jugador<\/span>/);
  });

  it("partida entre personajes: los mismos textos que antes, sin «Jugador» ni «Tú»", () => {
    const state = createGame([...CHARACTER_IDS]);
    const result = applyAction(state, { type: "roll", playerId: state.turn, value: 3 });
    if (!result.ok) throw new Error(result.error);
    const html = render(game(result.state, { version: 2, lastAction: { type: "roll", playerId: state.turn, value: 3 }, lastEvents: result.events }), false);
    expect(html).toContain("Brava saca un 3");
    expect(html).toContain("Brava tira el dado");
    expect(html).not.toMatch(/\bJugador\b|>Tú<|Has sacado|Tu turno/); // «Jugadores» (el panel) sí
  });

  it("con un 5 y varias fichas en casa (jugadas equivalentes): sin botones de ficha y avisando de que se mueve sola", () => {
    const rolled = applyAction(createHumanMatch("pink"), { type: "roll", playerId: HUMAN_ID, value: 5 });
    if (!rolled.ok) throw new Error(rolled.error);
    const html = render(game(rolled.state, { version: 2 }), true);
    expect(html).toContain("Todas tus jugadas son iguales: se mueve sola");
    expect(buttonWith(html, "Ficha 1")).toBeNull();
    expect(svgOf(html).match(/role="button"/g)).toHaveLength(4); // en el tablero se pueden seguir pulsando
  });
});
