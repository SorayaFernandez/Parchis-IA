import Link from "next/link";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Lo que necesitan los controles del jugador humano (los calcula LiveGame con `playerView.ts`). */
export interface PlayerControlsProps {
  role: "player" | "spectator";
  /** Qué toca ahora («Tu turno: lanza el dado», «Turno de Brava», «Enviando tu jugada…»…). */
  statusText: string;
  /** Puede lanzar el dado ahora (su turno, sin dado ni bonus, sin acción ni animación en curso). */
  canRoll: boolean;
  onRoll?: () => void;
  /** Fichas que puede elegir (con varias; con una sola se mueve sola). */
  pieceChoices: readonly number[];
  onSelectPiece?: (pieceIndex: number) => void;
  /** Hay una acción enviada esperando respuesta. */
  acting: boolean;
  /** La partida ha terminado: se ofrece empezar otra. */
  finished?: boolean;
  /** Último aviso (error de una jugada, pérdida del asiento…). */
  message: { text: string; tone: "info" | "error" } | null;
}

/**
 * Controles del jugador humano dentro del panel del dado (el texto de qué toca, `statusText`, lo muestra el propio
 * panel en lugar del de la fase): «Lanzar dado» o, con varias jugadas, la elección de ficha (además de pulsarla en
 * el tablero; útil en el móvil y con teclado). Como espectador, solo el aviso. Sin hooks: solo presentación.
 */
export function PlayerControls({ role, canRoll, onRoll, pieceChoices, onSelectPiece, acting, finished = false, message }: PlayerControlsProps) {
  // Con varias fichas posibles, en lugar del dado (que no se puede lanzar) se ofrecen las fichas.
  const choosing = pieceChoices.length > 1;
  return (
    <div className="flex flex-col gap-2" data-player-role={role}>
      {role === "player" && !finished && (
        <div className="flex flex-wrap items-center gap-1.5">
          {choosing ? (
            pieceChoices.map((index) => (
              <Button
                key={index}
                variant="outline"
                size="sm"
                onClick={() => onSelectPiece?.(index)}
                disabled={acting || !onSelectPiece}
                aria-label={`Mover la ficha ${index + 1}`}
              >
                Ficha {index + 1}
              </Button>
            ))
          ) : (
            <Button onClick={onRoll} disabled={!canRoll || !onRoll} aria-busy={acting} className="w-full sm:w-auto">
              {acting ? "Enviando…" : "Lanzar dado"}
            </Button>
          )}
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
