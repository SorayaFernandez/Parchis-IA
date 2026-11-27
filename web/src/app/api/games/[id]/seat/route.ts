// GET /api/games/[id]/seat — ¿tiene quien pregunta el asiento del jugador humano de esta partida?
// Respuesta 200: { "seated": true | false }. Nunca devuelve el token ni dice por qué no hay asiento (sin cookie,
// de otra partida, caducado, manipulado o modo humano desactivado: siempre `false`).
// Existe por la cookie `__Host-parchis_seat` (HttpOnly y SameSite=Strict): JavaScript no puede leerla y, al
// abrir la partida desde un enlace de otro sitio, la carga inicial de la página no la recibe (tampoco al
// recargar esa pestaña, medido en Chrome 145), pero una petición del mismo origen como esta sí.
// Mismo límite de lectura que GET /api/games/[id]; siempre `no-store`.

import { readSeatConfig, requestHasSeat } from "@/lib/game/seat";
import { NO_STORE } from "@/lib/http/responses";
import { guardRead } from "@/lib/security/guards";

export async function GET(request: Request, ctx: RouteContext<"/api/games/[id]/seat">) {
  const limited = await guardRead(request);
  if (limited) return limited;

  const { id } = await ctx.params;
  const seat = readSeatConfig(process.env);
  const seated = seat.enabled && requestHasSeat(request, seat.secret, id, Math.floor(Date.now() / 1000));
  return Response.json({ seated }, { headers: NO_STORE });
}
