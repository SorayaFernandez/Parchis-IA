// Texto en español para los eventos del motor (registro del turno en el HUD).

import type { GameEvent, PlayerId } from "@/lib/engine";
import { HUMAN_ID } from "@/lib/game/match";

export type PlayerNames = Readonly<Record<PlayerId, string>>;

const placeLabel = (n: number) => `${n}º`;

/**
 * Descripción breve de un evento, o `null` si no aporta información al espectador
 * (por ejemplo `turn_changed`, que ya se ve en el panel de jugadores).
 * Las jugadas de `you` (por defecto, el jugador humano: lo que ve quien juega) se cuentan en segunda persona
 * («Has sacado un 3», «Brava te captura una ficha»), nunca con «Tú» como si fuera un nombre en tercera persona.
 * Con `you: null` (quien solo mira), todas en tercera persona con el nombre de `names`. Las de los personajes,
 * como siempre.
 */
export function describeEvent(event: GameEvent, names: PlayerNames, { you: YOU = HUMAN_ID }: { you?: PlayerId | null } = {}): string | null {
  const name = (id: PlayerId) => names[id] ?? id;
  const you = YOU !== null && "playerId" in event && event.playerId === YOU;

  switch (event.type) {
    case "dice_rolled":
      return you ? `Has sacado un ${event.value}` : `${name(event.playerId)} saca un ${event.value}`;
    case "no_moves":
      return you ? `No puedes mover con un ${event.value}` : `${name(event.playerId)} no puede mover con un ${event.value}`;
    case "piece_moved": {
      if (event.from.state === "base") return you ? "Sacas una ficha de casa" : `${name(event.playerId)} saca una ficha de casa`;
      const how = event.withBonus ? `${event.distance} de bonus` : `${event.distance}`;
      return you ? `Avanzas ${how}` : `${name(event.playerId)} avanza ${how}`;
    }
    case "piece_captured":
      if (you) return `Capturas una ficha de ${name(event.victimId)}`;
      if (YOU !== null && event.victimId === YOU) return `${name(event.playerId)} te captura una ficha`;
      return `${name(event.playerId)} captura una ficha de ${name(event.victimId)}`;
    case "piece_reached_goal":
      return you ? "Llevas una ficha a la meta" : `${name(event.playerId)} lleva una ficha a la meta`;
    case "bonus_granted":
      return you ? `Bonus de +${event.amount} para ti` : `Bonus de +${event.amount} para ${name(event.playerId)}`;
    case "bonus_lost":
      return you
        ? `Pierdes el bonus de +${event.amount}: no puedes usarlo`
        : `${name(event.playerId)} pierde el bonus de +${event.amount}: no puede usarlo`;
    case "third_six_penalty":
      if (you) return event.pieceIndex === null ? "Tercer 6: pierdes el turno" : "Tercer 6: tu última ficha vuelve a casa";
      return event.pieceIndex === null
        ? `Tercer 6 de ${name(event.playerId)}: pierde el turno`
        : `Tercer 6 de ${name(event.playerId)}: su última ficha vuelve a casa`;
    case "roll_again":
      return you ? "Vuelves a tirar" : `${name(event.playerId)} vuelve a tirar`;
    case "turn_timeout":
      return you ? "Se te ha acabado el tiempo" : `${name(event.playerId)} agota su tiempo`;
    case "player_finished":
      return you ? `Terminas en ${placeLabel(event.place)} lugar` : `${name(event.playerId)} termina en ${placeLabel(event.place)} lugar`;
    case "game_finished":
      return YOU !== null && event.winner === YOU ? "Fin de la partida: has ganado" : `Fin de la partida: gana ${name(event.winner)}`;
    case "turn_changed":
      return null;
  }
}
