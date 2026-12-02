"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { GameResponse } from "@/lib/game/api";
import type { HumanIntent } from "@/lib/game/humanAction";
import type { HumanActResult, LiveView } from "@/lib/game/liveController";
import { isHumanMatch, PLAYER_NAMES } from "@/lib/game/match";
import {
  actionErrorText,
  autoMovePiece,
  canPlayerRoll,
  checkSeat,
  playerStatus,
  playerStatusText,
  resolveRole,
  selectablePieces,
  type PlayerContext,
  type PlayerRole,
} from "@/lib/game/playerView";
import type { PlayerViewProps } from "./GameView";
import { useCountdown } from "./useCountdown";

/** Pausa antes de mover sola la ficha cuando todas las jugadas son equivalentes (para que se vea el dado). */
const AUTO_MOVE_MS = 700;

/**
 * Jugador humano en /partida/[id] (modo «tú contra tres»). Devuelve las props de `GameView.player`, o `undefined`
 * en las partidas entre personajes (que no cambian).
 * - Rol: juega quien tiene el asiento de ESTA partida. El servidor lo comprueba al cargar la página (`seated`);
 *   si no lo trae (p. ej., se llegó desde un enlace de otro sitio: la cookie es SameSite=Strict), se pregunta una
 *   vez con una petición del mismo origen. La cookie es HttpOnly: aquí nunca se lee. Si el servidor responde
 *   `no_seat` a una jugada, pasa a espectador con una explicación.
 * - Acciones: `act` del controlador (una a la vez, sin reintentos automáticos). Las fichas se eligen en el tablero,
 *   también si solo hay una jugada legal. Solo con varias jugadas equivalentes la ficha se mueve sola, una vez por
 *   versión (si falla, no se repite: queda para que la elija la persona).
 */
export function usePlayer({
  initial,
  seated,
  view,
  act,
  currentVersion,
  visible,
  now,
}: {
  initial: GameResponse;
  seated: boolean;
  view: LiveView;
  act: (intent: HumanIntent) => Promise<HumanActResult>;
  /** Última versión conocida por el controlador en este momento (tras una respuesta, ya resincronizada). */
  currentVersion: () => number;
  visible: boolean;
  /** Reloj monótono del controlador (para la cuenta atrás del plazo de 60 s). */
  now: () => number;
}): PlayerViewProps | undefined {
  const human = isHumanMatch(initial.state);
  const [checkedSeat, setCheckedSeat] = useState<boolean | null>(seated ? true : null);
  const [seatLost, setSeatLost] = useState(false);
  /** Último aviso, ligado a la versión en la que se produjo (al cambiar de versión deja de mostrarse). */
  const [notice, setNotice] = useState<{ version: number; text: string } | null>(null);
  const lastAuto = useRef<number | null>(null);

  // Sin asiento en la carga inicial: comprobarlo una vez con una petición del mismo origen.
  useEffect(() => {
    if (!human || seated) return;
    let active = true;
    void checkSeat((...args) => fetch(...args), initial.id).then((ok) => {
      if (active) setCheckedSeat(ok);
    });
    return () => {
      active = false;
    };
  }, [human, seated, initial.id]);

  const role: PlayerRole = resolveRole({ humanMatch: human, seat: checkedSeat, seatLost });
  const state = view.display.state;
  // Plazo de la fase del humano (para quien juega y para quien mira). Agotado: los controles se desactivan.
  const countdown = useCountdown(human ? view.turnTimer : null, now);
  const ctx: PlayerContext = {
    role,
    awaitingHuman: view.awaitingHuman,
    acting: view.acting,
    animating: view.animation !== null,
    timeUp: countdown?.timeUp ?? false,
  };
  const latestVersion = view.latest.version;

  const perform = useCallback(
    async (intent: HumanIntent) => {
      setNotice(null);
      const result = await act(intent);
      // `turn_expired` sin enviar (el plazo ya llegó a cero aquí): la cuenta atrás ya lo explica.
      if (result.ok || result.error === "busy" || result.notSent) return;
      if (result.error === "no_seat") setSeatLost(true);
      // Se ata a la versión de después de la respuesta (tras un conflicto, el controlador ya se ha puesto al día):
      // al llegar otra versión, el aviso deja de mostrarse.
      setNotice({ version: currentVersion(), text: actionErrorText(result.error, result) });
    },
    [act, currentVersion],
  );

  // Varias jugadas equivalentes: se hace sola, una vez por versión y con la pestaña visible (con una sola, no).
  const auto = role === "player" ? autoMovePiece(state, ctx) : null;
  useEffect(() => {
    if (auto === null || !visible || lastAuto.current === latestVersion) return;
    const timer = setTimeout(() => {
      lastAuto.current = latestVersion;
      void perform({ type: "move", pieceIndex: auto });
    }, AUTO_MOVE_MS);
    return () => clearTimeout(timer);
  }, [auto, visible, latestVersion, perform]);

  if (!human) return undefined;
  const status = playerStatus(state, ctx);
  const selectable = selectablePieces(state, ctx);
  const message = seatLost
    ? { text: actionErrorText("no_seat"), tone: "error" as const }
    : notice && notice.version === latestVersion
      ? { text: notice.text, tone: "error" as const }
      : null;
  return {
    role,
    statusText: playerStatusText(status, PLAYER_NAMES),
    canRoll: canPlayerRoll(state, ctx),
    onRoll: () => void perform({ type: "roll" }),
    onSelectPiece: (pieceIndex) => void perform({ type: "move", pieceIndex }),
    selectablePieces: selectable,
    acting: view.acting,
    finished: view.latest.status === "finished",
    message,
    countdown,
  };
}
