"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, type CSSProperties } from "react";
import { Button } from "@/components/ui/button";
import { COLOR_HEX, COLOR_LABEL, PIECE_IMAGES, PIECE_IMAGE_SCALE } from "@/lib/board/geometry";
import { COLORS, type Color } from "@/lib/engine";
import { CHARACTERS } from "@/lib/game/characters";
import { NewGameController, type NewGameState } from "@/lib/home/newGame";
import { cn } from "@/lib/utils";

/** Nombre del personaje de cada color: es el que no juega si eliges ese color. */
const CHARACTER_OF: Readonly<Record<Color, string>> = Object.fromEntries(CHARACTERS.map((c) => [c.color, c.name])) as Record<Color, string>;

/** El color en mayúscula inicial («Rosa», «Morado»…). */
const label = (color: Color) => COLOR_LABEL[color].charAt(0).toUpperCase() + COLOR_LABEL[color].slice(1);

/**
 * «Jugar contra la IA»: eliges uno de los cuatro colores y juegas contra los otros tres personajes (el del color
 * elegido no participa). Crea la partida con POST /api/games `{ mode: "human", color }` y abre /partida/[id]; el
 * servidor emite la cookie del asiento. `enabled`: el servidor tiene el modo humano configurado.
 */
export function PlayVsAi({ enabled }: { enabled: boolean }) {
  const router = useRouter();
  const [controller] = useState(
    () => new NewGameController({ fetch: (...args) => fetch(...args), navigate: (href) => router.push(href) }),
  );
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [color, setColor] = useState<Color>("pink");
  // Como «Nueva partida»: al salir de la portada (se oculta con <Activity>) vuelve a reposo.
  useEffect(() => () => controller.reset(), [controller]);
  return (
    <PlayVsAiView
      enabled={enabled}
      state={state}
      color={color}
      onColor={setColor}
      onPlay={() => void controller.create({ mode: "human", color })}
    />
  );
}

/** Presentación (sin hooks): los cuatro colores, el botón de jugar, el progreso y los errores. */
export function PlayVsAiView({
  enabled,
  state,
  color,
  onColor,
  onPlay,
}: {
  enabled: boolean;
  state: NewGameState;
  color: Color;
  onColor: (color: Color) => void;
  onPlay: () => void;
}) {
  const creating = state.kind === "creating";
  return (
    <div className="flex flex-col items-center gap-6">
      <fieldset className="w-full" disabled={!enabled || creating}>
        <legend className="mb-4 w-full text-center text-sm font-medium text-slate-300">Elige tu color</legend>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {COLORS.map((c) => {
            const selected = c === color;
            return (
              <label
                key={c}
                className={cn(
                  "relative flex cursor-pointer flex-col items-center gap-2 rounded-2xl border bg-slate-950/60 p-4 text-center transition-colors",
                  "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-white/70 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60",
                  selected ? "border-(--piece) bg-white/[0.06]" : "border-white/10 hover:border-white/30",
                )}
                style={{ "--piece": COLOR_HEX[c], boxShadow: selected ? `0 0 28px -10px ${COLOR_HEX[c]}` : undefined } as CSSProperties}
              >
                <input type="radio" name="color" value={c} checked={selected} onChange={() => onColor(c)} className="sr-only" />
                <span className="relative size-14 overflow-hidden rounded-full" aria-hidden="true">
                  <Image
                    src={PIECE_IMAGES[c]}
                    alt=""
                    width={56}
                    height={56}
                    unoptimized
                    className="absolute top-1/2 left-1/2 max-w-none -translate-1/2"
                    style={{ width: `${PIECE_IMAGE_SCALE * 100}%`, height: `${PIECE_IMAGE_SCALE * 100}%`, filter: `drop-shadow(0 0 8px ${COLOR_HEX[c]})` }}
                  />
                </span>
                <span className="text-base font-bold" style={{ color: COLOR_HEX[c] }}>
                  {label(c)}
                </span>
                <span className="text-xs text-slate-400">Sustituyes a {CHARACTER_OF[c]}</span>
              </label>
            );
          })}
        </div>
      </fieldset>

      <div className="flex flex-col items-center gap-3">
        <Button
          size="lg"
          className="h-12 rounded-2xl px-8 text-base font-bold"
          style={{ backgroundColor: COLOR_HEX[color], color: "#020617" }}
          onClick={onPlay}
          disabled={!enabled || creating}
          aria-busy={creating}
        >
          {creating ? "Creando partida…" : state.kind === "error" ? "Reintentar" : `Jugar con ${COLOR_LABEL[color]}`}
        </Button>
        <p role="status" aria-live="polite" className="min-h-5 text-sm text-slate-400">
          {creating ? "Preparando el tablero y a tus tres rivales…" : ""}
        </p>
        {!enabled && <p className="max-w-md text-center text-sm text-amber-300">Ahora mismo no se puede jugar contra la IA. Puedes ver una partida entre los cuatro personajes.</p>}
        {state.kind === "error" && (
          <p role="alert" className="max-w-sm text-center text-sm text-red-400">
            {state.message}
          </p>
        )}
      </div>
    </div>
  );
}
