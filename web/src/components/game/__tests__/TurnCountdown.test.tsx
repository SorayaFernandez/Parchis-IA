// Cuenta atrás del plazo de 60 s del turno humano: textos y controles para quien juega y para quien mira, y
// partidas entre personajes sin cambios. HTML con react-dom/server.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createGame, type GameState } from "@/lib/engine";
import type { GameResponse } from "@/lib/game/api";
import { CHARACTER_IDS } from "@/lib/game/characters";
import { PLAYER_NAMES, createHumanMatch } from "@/lib/game/match";
import {
  canPlayerRoll,
  countdownText,
  countdownView,
  playerStatus,
  playerStatusText,
  selectablePieces,
  autoMovePiece,
  type CountdownView,
  type PlayerContext,
} from "@/lib/game/playerView";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));

const { GameView } = await import("../GameView");
const { GameScreen } = await import("../GameScreen");

const ID = "3f39156e-12ec-4bd0-86af-58a5ccf8cd66";
const game = (state: GameState): GameResponse => ({
  id: ID, version: 1, status: state.status, winner: state.winner, state, lastAction: null, lastEvents: [],
  createdAt: "2026-11-11T00:00:00+00:00", updatedAt: "2026-11-11T00:00:00+00:00", finishedAt: null,
});
const rollButton = (html: string) => /<button[^>]*>Lanzar dado<\/button>/.exec(html)?.[0] ?? null;
const isDisabled = (tag: string | null) => tag !== null && /\sdisabled(=""|(?=[\s>]))/.test(tag.slice(0, tag.indexOf(">") + 1));

/** Lo que calcula `usePlayer` para la vista, con el plazo dado. */
function renderWith(role: "player" | "spectator", countdown: CountdownView | null) {
  const state = createHumanMatch("pink");
  const ctx: PlayerContext = { role, awaitingHuman: true, acting: false, animating: false, timeUp: countdown?.timeUp ?? false };
  return renderToStaticMarkup(
    <GameView
      game={game(state)}
      player={{
        role,
        statusText: playerStatusText(playerStatus(state, ctx), PLAYER_NAMES),
        canRoll: canPlayerRoll(state, ctx),
        onRoll: () => {},
        onSelectPiece: () => {},
        selectablePieces: selectablePieces(state, ctx),
        acting: false,
        finished: false,
        message: null,
        countdown,
      }}
    />,
  );
}

describe("cuenta atrás (puro)", () => {
  it("segundos redondeados hacia arriba desde el plazo del controlador; agotada a cero o si ya se pidió al servidor", () => {
    const timer = { deadlineAt: 100_000, limitMs: 60_000, expired: false };
    expect(countdownView(timer, 40_000)).toEqual({ seconds: 60, limitSeconds: 60, timeUp: false });
    expect(countdownView(timer, 40_001)).toEqual({ seconds: 60, limitSeconds: 60, timeUp: false });
    expect(countdownView(timer, 41_000)).toMatchObject({ seconds: 59 });
    expect(countdownView(timer, 99_999)).toEqual({ seconds: 1, limitSeconds: 60, timeUp: false });
    expect(countdownView(timer, 100_000)).toEqual({ seconds: 0, limitSeconds: 60, timeUp: true });
    expect(countdownView(timer, 200_000)).toMatchObject({ seconds: 0, timeUp: true });
    expect(countdownView({ ...timer, expired: true }, 50_000)).toMatchObject({ seconds: 50, timeUp: true });
    expect(countdownView(null, 0)).toBeNull();
  });

  it("textos para quien juega y para quien mira", () => {
    const live = { seconds: 42, limitSeconds: 60, timeUp: false };
    const up = { seconds: 0, limitSeconds: 60, timeUp: true };
    expect(countdownText(live, "player")).toBe("Te quedan 42 s");
    expect(countdownText(live, "spectator")).toBe("Al jugador le quedan 42 s");
    expect(countdownText(up, "player")).toBe("Se acabó el tiempo: el sistema juega por ti…");
    expect(countdownText(up, "spectator")).toBe("Se acabó el tiempo: el sistema juega por el jugador…");
  });

  it("agotada: sin dado, sin fichas ni movimiento automático desde el navegador", () => {
    const state = createHumanMatch("pink");
    const ctx: PlayerContext = { role: "player", awaitingHuman: true, acting: false, animating: false, timeUp: true };
    expect(playerStatus(state, ctx)).toEqual({ kind: "time_up" });
    expect(playerStatusText({ kind: "time_up" }, PLAYER_NAMES)).toBe("Se acabó el tiempo: el sistema juega por ti…");
    expect(canPlayerRoll(state, ctx)).toBe(false);
    expect(selectablePieces(state, ctx)).toEqual([]);
    expect(autoMovePiece(state, ctx)).toBeNull();
    // Sin agotar, como siempre.
    expect(canPlayerRoll(state, { ...ctx, timeUp: false })).toBe(true);
  });
});

describe("cuenta atrás en la pantalla de partida", () => {
  it("jugador: «Te quedan 60 s», barra llena y el dado activo", () => {
    const html = renderWith("player", { seconds: 60, limitSeconds: 60, timeUp: false });
    expect(html).toContain('data-turn-countdown="60"');
    expect(html).toContain("Te quedan 60 s");
    expect(html).toContain('role="timer"');
    expect(html).toContain("width:100%");
    expect(isDisabled(rollButton(html))).toBe(false);
  });

  it("jugador, últimos 10 s: aviso en ámbar", () => {
    const html = renderWith("player", { seconds: 8, limitSeconds: 60, timeUp: false });
    expect(html).toContain("Te quedan 8 s");
    expect(html).toMatch(/text-amber-300[^"]*"[^>]*>Te quedan 8 s/);
  });

  it("jugador, agotada: «Se acabó el tiempo: el sistema juega por ti…» una sola vez y el dado desactivado", () => {
    const html = renderWith("player", { seconds: 0, limitSeconds: 60, timeUp: true });
    expect(html.split("Se acabó el tiempo: el sistema juega por ti…").length - 1).toBe(1);
    expect(html).toContain('data-turn-countdown="time-up"');
    expect(isDisabled(rollButton(html))).toBe(true);
    expect(html).not.toContain("Tu turno: lanza el dado");
  });

  it("espectador: ve el tiempo del jugador y el aviso al agotarse, sin controles", () => {
    const live = renderWith("spectator", { seconds: 33, limitSeconds: 60, timeUp: false });
    expect(live).toContain("Al jugador le quedan 33 s");
    expect(rollButton(live)).toBeNull();
    const up = renderWith("spectator", { seconds: 0, limitSeconds: 60, timeUp: true });
    expect(up).toContain("Se acabó el tiempo: el sistema juega por el jugador…");
    expect(up).toContain('role="status"');
    expect(rollButton(up)).toBeNull();
  });

  it("sin plazo conocido (o fuera del turno del humano): sin cuenta atrás", () => {
    expect(renderWith("player", null)).not.toContain("data-turn-countdown");
  });

  it("HTML inicial del servidor (sin reloj): sin cuenta atrás; partidas entre personajes: nunca", () => {
    const human = renderToStaticMarkup(<GameScreen result={{ kind: "ok", game: game(createHumanMatch("pink")) }} seated />);
    expect(human).not.toContain("data-turn-countdown");
    const ai = renderToStaticMarkup(<GameScreen result={{ kind: "ok", game: game(createGame([...CHARACTER_IDS])) }} seated={false} />);
    expect(ai).not.toContain("data-turn-countdown");
    expect(ai).not.toContain("Te quedan");
    expect(ai).not.toContain("Se acabó el tiempo");
  });
});
