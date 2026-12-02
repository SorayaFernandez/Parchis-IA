import Link from "next/link";
import { Button } from "@/components/ui/button";
import { countdownText, type CountdownView } from "@/lib/game/playerView";
import { cn } from "@/lib/utils";

/** Lo que necesitan los controles del jugador humano (los calcula LiveGame con `playerView.ts`). */
export interface PlayerControlsProps {
  role: "player" | "spectator";
  /** Qué toca ahora («Tu turno: lanza el dado», «Turno de Brava», «Enviando tu jugada…»…). */
  statusText: string;
  /** Puede lanzar el dado ahora (su turno, sin dado ni bonus, sin acción ni animación en curso). */
  canRoll: boolean;
  onRoll?: () => void;
  /** Elegir una ficha: se hace pulsándola en el tablero (`GameView` lo pasa a `ParchisBoard`), no desde aquí. */
  onSelectPiece?: (pieceIndex: number) => void;
  /** Hay una acción enviada esperando respuesta. */
  acting: boolean;
  /** La partida ha terminado: se ofrece empezar otra. */
  finished?: boolean;
  /** Último aviso (error de una jugada, pérdida del asiento…). */
  message: { text: string; tone: "info" | "error" } | null;
  /** Plazo de 60 s de la fase del humano (para quien juega y para quien mira); `null` si no es su turno. */
  countdown?: CountdownView | null;
}

/**
 * Cuenta atrás del turno humano: segundos y una barra que se vacía. Agotada, el aviso de que juega el sistema (a
 * quien juega se lo dice además el texto del panel, así que aquí solo se ve la barra vacía).
 */
export function TurnCountdown({ countdown, role }: { countdown: CountdownView; role: PlayerControlsProps["role"] }) {
  const { seconds, limitSeconds, timeUp } = countdown;
  const urgent = !timeUp && seconds <= 10;
  const percent = limitSeconds > 0 ? Math.min(100, (seconds / limitSeconds) * 100) : 0;
  return (
    <div className="flex flex-col gap-1" data-turn-countdown={timeUp ? "time-up" : seconds}>
      {!(timeUp && role === "player") && (
        <p
          role={timeUp ? "status" : "timer"}
          aria-live={timeUp ? "polite" : "off"}
          className={cn("text-sm font-semibold tabular-nums", timeUp ? "text-amber-300" : urgent ? "text-amber-300" : "text-slate-200")}
        >
          {countdownText(countdown, role)}
        </p>
      )}
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10" aria-hidden="true">
        <div
          className={cn("h-full rounded-full transition-[width] duration-300 ease-linear", urgent || timeUp ? "bg-amber-400" : "bg-emerald-400")}
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

/**
 * Controles del jugador humano dentro del panel del dado (el texto de qué toca, `statusText`, lo muestra el propio
 * panel en lugar del de la fase): «Lanzar dado», activo solo cuando puede tirar. Las fichas se eligen pulsándolas
 * en el tablero (botones accesibles con teclado), también si solo hay una jugada legal; solo con varias jugadas
 * equivalentes la ficha se mueve sola. Como espectador, solo el aviso. Sin hooks: solo presentación.
 */
export function PlayerControls({ role, canRoll, onRoll, acting, finished = false, message, countdown = null }: PlayerControlsProps) {
  return (
    <div className="flex flex-col gap-2" data-player-role={role}>
      {countdown && !finished && <TurnCountdown countdown={countdown} role={role} />}
      {role === "player" && !finished && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button onClick={onRoll} disabled={!canRoll || !onRoll} aria-busy={acting} className="w-full sm:w-auto">
            {acting ? "Enviando…" : "Lanzar dado"}
          </Button>
        </div>
      )}
      {role === "spectator" && !finished && (
        <p className="text-xs text-slate-400">Solo puedes mirar: esta partida la juega otra persona o el acceso a ella ya no es válido en este navegador.</p>
      )}
      {finished && (
        <Link href="/#jugar" className="text-sm font-semibold text-emerald-300 underline-offset-4 hover:underline">
          Jugar otra partida
        </Link>
      )}
      {message && (
        <p role={message.tone === "error" ? "alert" : undefined} className={cn("text-xs", message.tone === "error" ? "text-red-300" : "text-slate-300")}>
          {message.text}
        </p>
      )}
    </div>
  );
}
