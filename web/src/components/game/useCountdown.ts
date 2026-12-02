"use client";

import { useCallback, useSyncExternalStore } from "react";
import type { TurnCountdown } from "@/lib/game/liveController";
import { countdownView, type CountdownView } from "@/lib/game/playerView";

/** Cada cuánto se vuelve a leer el reloj (la vista solo cambia cuando cambia el segundo). */
const TICK_MS = 250;

/**
 * Cuenta atrás del plazo del turno humano. Lee el reloj monótono del controlador (`now`), no la hora del
 * navegador: el plazo ya viene calculado con `deadline − serverTime` de PostgreSQL. Sin plazo, `null` y sin
 * temporizadores. En el servidor (HTML inicial), `null`.
 */
export function useCountdown(timer: TurnCountdown | null, now: () => number): CountdownView | null {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!timer || timer.expired) return () => {};
      const id = window.setInterval(onChange, TICK_MS);
      return () => window.clearInterval(id);
    },
    [timer],
  );
  // Un número (segundos) y un booleano: el valor es estable entre lecturas del mismo segundo.
  const key = useSyncExternalStore(
    subscribe,
    () => {
      const view = countdownView(timer, now());
      return view ? `${view.seconds}|${view.limitSeconds}|${view.timeUp ? 1 : 0}` : "";
    },
    () => "",
  );
  if (!key) return null;
  const [seconds, limitSeconds, timeUp] = key.split("|");
  return { seconds: Number(seconds), limitSeconds: Number(limitSeconds), timeUp: timeUp === "1" };
}
