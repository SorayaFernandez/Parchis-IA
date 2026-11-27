import { COLOR_HEX, COLOR_LABEL, PIECE_IMAGES, PIECE_IMAGE_SCALE } from "@/lib/board/geometry";
import { PIECE_HALO_RATIO, PIECE_RING_RATIO, type BoardSlot, type PieceLayout } from "@/lib/board/layout";
import { cn } from "@/lib/utils";
import type { KeyboardEvent } from "react";

function describeSlot(slot: BoardSlot): string {
  switch (slot.kind) {
    case "base":
      return "en casa";
    case "goal":
      return "en la meta";
    case "track":
      return `en la casilla ${slot.cell}`;
    case "stretch":
      return `en el pasillo final (${slot.index + 1} de 7)`;
  }
}

interface BoardPieceProps {
  piece: PieceLayout;
  highlighted?: boolean;
  /** Se está moviendo casilla a casilla: velocidad constante para encadenar los saltos. */
  moving?: boolean;
  /** Duración de la transición hasta la posición actual. */
  transitionMs?: number;
  /**
   * Ficha que el jugador humano puede mover ahora: se vuelve un botón (clic, toque, Enter o Espacio) con una
   * zona de pulsación mayor que la ficha. Sin él, la ficha es solo un dibujo (como siempre).
   */
  onSelect?: () => void;
}

/** Ficha: halo de color + imagen del original con sombra (como GamePieces.tsx). */
export function BoardPiece({ piece, highlighted = false, moving = false, transitionMs = 300, onSelect }: BoardPieceProps) {
  const color = COLOR_HEX[piece.color];
  const half = piece.size / 2;
  // Se compensa el margen transparente del PNG para que la ficha visible mida `piece.size`.
  const imageSize = piece.size * PIECE_IMAGE_SCALE;
  const label = `Ficha ${piece.pieceIndex + 1} ${COLOR_LABEL[piece.color]}, ${describeSlot(piece.slot)}`;
  const interactive = onSelect
    ? {
        role: "button",
        tabIndex: 0,
        "aria-label": `Mover la ${label.charAt(0).toLowerCase()}${label.slice(1)}`,
        onClick: onSelect,
        onKeyDown: (event: KeyboardEvent<SVGGElement>) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect();
          }
        },
      }
    : {};

  return (
    <g
      className={cn(
        "transition-transform motion-reduce:transition-none",
        onSelect && "group/piece cursor-pointer outline-none",
      )}
      style={{
        transform: `translate(${piece.x}px, ${piece.y}px)`,
        transitionDuration: `${transitionMs}ms`,
        transitionTimingFunction: moving ? "linear" : "ease-out",
      }}
      {...interactive}
    >
      <title>{label}</title>
      {/* Zona de pulsación (invisible) mayor que la ficha: en el móvil, las fichas miden pocos píxeles. */}
      {onSelect && <circle r={Math.max(half * 1.8, 40)} fill="transparent" />}
      {/* Foco del teclado. */}
      {onSelect && (
        <circle
          r={half * PIECE_RING_RATIO + 8}
          fill="none"
          stroke="white"
          strokeWidth={4}
          className="opacity-0 group-focus-visible/piece:opacity-100"
        />
      )}
      {highlighted && (
        <circle
          r={half * PIECE_RING_RATIO}
          fill="none"
          stroke="white"
          strokeWidth={3}
          className="animate-pulse"
        />
      )}
      <circle r={half * PIECE_HALO_RATIO} fill={color} opacity={0.18} />
      <image
        href={PIECE_IMAGES[piece.color]}
        x={-imageSize / 2}
        y={-imageSize / 2}
        width={imageSize}
        height={imageSize}
        style={{ filter: `drop-shadow(0 0 8px ${color})` }}
      />
    </g>
  );
}
