import { ParchisBoard } from "@/components/board/ParchisBoard";
import { ChatPanel } from "@/components/hud/ChatPanel";
import { DicePanel } from "@/components/hud/DicePanel";
import { PlayersPanel } from "@/components/hud/PlayersPanel";
import { TurnLog, type TurnLogEntry } from "@/components/hud/TurnLog";
import { COLOR_HEX, COLOR_LABEL } from "@/lib/board/geometry";
import type { ReactNode } from "react";
import type { ChatMessage } from "@/lib/chat/schemas";
import { getAvailableMoves, type GameAction, type GameState } from "@/lib/engine";
import type { GameResponse } from "@/lib/game/api";
import { HUMAN_ID, PLAYER_NAMES, SPECTATOR_NAMES, getHumanPlayer } from "@/lib/game/match";
import { describeEvent } from "@/lib/hud/events";
import type { Connection } from "@/lib/game/liveController";
import { inDisplayOrder } from "@/lib/hud/displayOrder";
import { getPlayerSummaries, getTurnInfo } from "@/lib/hud/summary";
import { cn } from "@/lib/utils";
import { FILL_PANEL, FILL_SCROLL, GAME_AREA, GAME_BOARD, GAME_GRID, LOG_LIST } from "./layout";
import { PlayerControls, type PlayerControlsProps } from "./PlayerControls";

// Se formatea en el servidor: zona horaria fija para que no dependa de dónde se ejecute.
const dateFormat = new Intl.DateTimeFormat("es-ES", {
  dateStyle: "short",
  timeStyle: "medium",
  timeZone: "Europe/Madrid",
});

// Nombres según quien mira: a quien juega, el humano es «Tú» (`PLAYER_NAMES`); a quien solo mira, «Jugador»
// (`SPECTATOR_NAMES`). Los personajes, por su nombre (en las partidas entre personajes, igual que siempre).
type Names = Readonly<Record<string, string>>;
const namesFor = (you: boolean): Names => (you ? PLAYER_NAMES : SPECTATOR_NAMES);

function connectionText(connection: Connection): { text: string; tone: "ok" | "warn" | "error" } | null {
  switch (connection.kind) {
    case "connecting":
      return { text: "Conectando…", tone: "warn" };
    case "live":
      return { text: "En directo", tone: "ok" };
    case "reconnecting":
      return { text: "Reconectando con el tiempo real…", tone: "warn" };
    case "paused":
      return { text: "En pausa mientras la pestaña está oculta", tone: "warn" };
    case "retrying":
      return { text: `${connection.message} Reintentando…`, tone: "warn" };
    case "error":
      return { text: connection.message, tone: "error" };
    case "finished":
      return null;
  }
}

/** Aviso superior: partida en curso (con el turno) o terminada (ganador y clasificación). */
function GameStatusBanner({
  game,
  connection,
  demo,
  role,
}: {
  game: GameResponse;
  connection?: Connection;
  demo: boolean;
  /** Partida con jugador humano: si quien mira juega o solo mira. */
  role?: PlayerControlsProps["role"];
}) {
  const { state } = game;
  const humanColor = getHumanPlayer(state)?.color;
  // Solo a quien juega se le habla de tú («Tu turno», «¡Has ganado!»).
  const you = role === "player";
  const names = namesFor(you);
  const nameOf = (id: string) => names[id] ?? id;

  if (game.status === "finished") {
    return (
      <section
        aria-label="Resultado"
        className="rounded-2xl border border-amber-400/40 bg-amber-400/10 p-4 xl:py-3"
      >
        <p className="text-xs font-medium tracking-widest text-amber-300 uppercase">Partida terminada</p>
        <p className="mt-1 text-2xl font-bold">
          {you && game.winner === HUMAN_ID ? (
            <span style={{ color: COLOR_HEX[state.players.find((p) => p.id === game.winner)!.color] }}>¡Has ganado!</span>
          ) : (
            <>
              Gana{" "}
              <span style={{ color: COLOR_HEX[state.players.find((p) => p.id === game.winner)!.color] }}>
                {nameOf(game.winner!)}
              </span>
            </>
          )}
        </p>
        <ol className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-300">
          {state.ranking.map((id, i) => {
            const color = state.players.find((p) => p.id === id)?.color;
            return (
              <li key={id} className="flex items-center gap-1.5">
                <span className="tabular-nums text-slate-400">{i + 1}º</span>
                {color && <span className="size-2.5 rounded-full" style={{ backgroundColor: COLOR_HEX[color] }} />}
                {nameOf(id)}
              </li>
            );
          })}
        </ol>
      </section>
    );
  }

  const turnColor = state.players.find((p) => p.id === state.turn)?.color;
  const status = connection ? connectionText(connection) : demo ? ({ text: "Demostración local", tone: "ok" } as const) : null;
  return (
    <section
      aria-label="Estado"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl border border-emerald-400/30 bg-emerald-400/5 px-4 py-3 xl:py-2"
    >
      <span className="flex items-center gap-2 text-sm font-semibold text-emerald-300">
        <span className="relative flex size-2.5">
          <span className="absolute inline-flex size-full rounded-full bg-emerald-400 opacity-75 motion-safe:animate-ping" />
          <span className="relative inline-flex size-2.5 rounded-full bg-emerald-400" />
        </span>
        En curso
      </span>
      <span className="text-sm text-slate-300">
        {you && state.turn === HUMAN_ID ? (
          <span className="font-semibold" style={turnColor ? { color: COLOR_HEX[turnColor] } : undefined}>
            Tu turno
          </span>
        ) : (
          <>
            Turno de{" "}
            <span className="font-semibold" style={turnColor ? { color: COLOR_HEX[turnColor] } : undefined}>
              {nameOf(state.turn)}
            </span>
          </>
        )}
      </span>
      {role && humanColor && (
        <span className="text-xs text-slate-400">
          {role === "player" ? (
            <>
              Juegas con{" "}
              <span className="font-semibold" style={{ color: COLOR_HEX[humanColor] }}>
                {COLOR_LABEL[humanColor]}
              </span>
            </>
          ) : (
            "Modo espectador"
          )}
        </span>
      )}
      {status && (
        <span
          role="status"
          aria-live="polite"
          className={cn(
            "ml-auto text-xs",
            status.tone === "ok" && "text-emerald-300/80",
            status.tone === "warn" && "text-amber-300",
            status.tone === "error" && "text-red-300",
          )}
        >
          {status.text}
        </span>
      )}
    </section>
  );
}

function describeAction(action: GameAction | null, you: boolean): string | null {
  if (!action) return null;
  const nameOf = (id: string) => namesFor(you)[id] ?? id;
  switch (action.type) {
    case "roll":
      return you && action.playerId === HUMAN_ID ? "Tiras el dado" : `${nameOf(action.playerId)} tira el dado`;
    case "move":
      return you && action.playerId === HUMAN_ID
        ? `Mueves la ficha ${action.pieceIndex + 1}`
        : `${nameOf(action.playerId)} mueve la ficha ${action.pieceIndex + 1}`;
    case "timeout":
      return "Turno agotado";
  }
}

function GameInfo({ game, demo }: { game: GameResponse; demo: boolean }) {
  return (
    // Desde lg va encima de «Últimas jugadas» (`order`); en móvil y tablet, el orden del HTML (debajo).
    <section aria-label="Datos de la partida" className="shrink-0 rounded-2xl border border-white/10 bg-white/5 p-4 text-sm lg:order-first xl:p-3">
      <h2 className="mb-2 text-xs font-medium tracking-widest text-slate-400 uppercase">Partida</h2>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt className="text-slate-400">Estado</dt>
        <dd>{game.status === "finished" ? "Terminada" : "En curso"}</dd>
        {demo ? (
          // La demo no tiene fechas ni id: se juega en el navegador, sin guardarse.
          <>
            <dt className="text-slate-400">Origen</dt>
            <dd>Demostración en este navegador (no se guarda)</dd>
          </>
        ) : (
          <>
            <dt className="text-slate-400">Actualizada</dt>
            <dd className="tabular-nums">{dateFormat.format(new Date(game.updatedAt))}</dd>
            {game.finishedAt && (
              <>
                <dt className="text-slate-400">Terminada</dt>
                <dd className="tabular-nums">{dateFormat.format(new Date(game.finishedAt))}</dd>
              </>
            )}
            <dt className="text-slate-400">ID</dt>
            <dd className="truncate font-mono text-xs leading-5 text-slate-300" title={game.id}>
              {game.id}
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}

/** Datos de la partida en directo (los aporta LiveGame); sin ellos, vista estática. */
export interface LiveBoardProps {
  /** Estado a dibujar en el tablero (fotograma de la animación o el estado mostrado). */
  boardState: GameState;
  movingKey: string | null;
  transitionMs?: number;
  animating: boolean;
  /** Cambia en cada tirada para animar el dado. */
  rollKey: number;
  /** Eventos de las últimas versiones mostradas (más reciente primero). */
  log: TurnLogEntry[];
  /** Estado de la conexión (en directo). La demo no tiene conexión. */
  connection?: Connection;
}

/** Partida con jugador humano (lo aporta LiveGame): controles del jugador y fichas que puede elegir. */
export interface PlayerViewProps extends PlayerControlsProps {
  /** Fichas propias que se pueden pulsar en el tablero ahora (las legales del motor). */
  selectablePieces: readonly number[];
}

/**
 * Partida en modo espectador: estado (en curso / terminada), tablero con las posiciones reales,
 * dado y turno, jugadores, jugadas y datos de la partida.
 * Solo presentación (sin hooks): sirve en el servidor (estático) y en LiveGame (en directo).
 */
export function GameView({
  game,
  live,
  chat,
  demo = false,
  controls,
  player,
}: {
  game: GameResponse;
  live?: LiveBoardProps;
  /** Mensajes del chat ya visibles (los de versiones que el tablero ha mostrado). Sin él, no hay panel. */
  chat?: readonly ChatMessage[];
  /** Demo de /tablero: el aviso dice «Demostración local» y el panel «Partida» no muestra fechas ni id. */
  demo?: boolean;
  /** Controles bajo el tablero (los de la demo). Sin ellos, todo es como siempre. */
  controls?: ReactNode;
  /** Partida con jugador humano: quien mira juega (asiento válido) o solo mira. Sin él, todo es como siempre. */
  player?: PlayerViewProps;
}) {
  const { state } = game;
  const finished = game.status === "finished";
  // Solo a quien juega (con su asiento) se le habla de tú; a quien mira, en tercera persona.
  const you = player?.role === "player";
  const names = namesFor(you);

  // Eventos de la última acción (es lo que guarda la partida), del más reciente al más antiguo.
  const actionText = describeAction(game.lastAction, you);
  const log = game.lastEvents
    .map((event) => describeEvent(event, names, { you: you ? HUMAN_ID : null }))
    .filter((text): text is string => text !== null)
    .reverse()
    .map((text, i) => ({ id: i, text }));

  return (
    // El HTML sigue el orden de móvil (aviso, tablero, dado/jugadores/jugadas, chat/datos); en
    // escritorio, cada bloque va a su zona de la rejilla (ver `layout.ts`).
    <div className={GAME_GRID}>
      <div className={GAME_AREA.banner}>
        <GameStatusBanner game={game} connection={live?.connection} demo={demo} role={player?.role} />
      </div>

      <section aria-label="Tablero" className={cn(GAME_AREA.board, controls && "flex-col items-center gap-3")}>
        <div
          className={cn(
            GAME_BOARD,
            // Con controles, el tablero deja sitio debajo para ellos (desde xl, el alto es limitado).
            controls && "xl:w-[min(100cqw,calc(100cqh_-_3.25rem))]",
            "rounded-3xl p-1 ring-1",
            finished ? "ring-amber-400/40" : "ring-emerald-400/20",
          )}
        >
          <ParchisBoard
            state={live?.boardState ?? state}
            highlightedPieces={finished || live?.animating ? [] : getAvailableMoves(state)}
            movingKey={live?.movingKey ?? null}
            transitionMs={live?.transitionMs}
            selectablePieces={player?.selectablePieces}
            selectablePlayerId={HUMAN_ID}
            onSelectPiece={player?.role === "player" ? player.onSelectPiece : undefined}
          />
        </div>
        {controls && <div className="flex shrink-0 flex-wrap justify-center gap-2">{controls}</div>}
      </section>

      <aside aria-label="Turno, jugadores y jugadas" className={GAME_AREA.right}>
        <DicePanel
          turn={getTurnInfo(state)}
          names={names}
          rollKey={live?.rollKey ?? 0}
          compact
          you={you}
          // A quien juega, lo que le toca («Tu turno: lanza el dado», «Enviando tu jugada…»); a quien mira, la fase.
          phaseLabel={you ? player?.statusText : undefined}
        >
          {player && <PlayerControls {...player} />}
        </DicePanel>
        {/* Orden visual (Chispa, Don Ernesto, Abuela Pilar, Brava); el del motor no cambia. */}
        <PlayersPanel players={inDisplayOrder(getPlayerSummaries(state))} names={names} compact />
        <TurnLog
          title={live ? "Últimas jugadas" : "Última jugada"}
          description={actionText}
          emptyText="Todavía no se ha jugado ningún turno."
          entries={live ? live.log.map((e) => (you && e.youText ? { id: e.id, text: e.youText } : e)) : log}
          className={FILL_PANEL}
          listClassName={LOG_LIST}
        />
      </aside>

      <aside aria-label="Chat y datos de la partida" className={GAME_AREA.left}>
        {chat && (
          <ChatPanel
            messages={chat}
            names={names}
            colors={Object.fromEntries(state.players.map((p) => [p.id, p.color]))}
            className={FILL_PANEL}
            scrollClassName={FILL_SCROLL}
          />
        )}
        <GameInfo game={game} demo={demo} />
      </aside>
    </div>
  );
}
