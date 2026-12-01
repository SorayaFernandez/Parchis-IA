// Guarda el mensaje de bienvenida de una partida «tú contra tres» (ver `welcome.ts`). Solo servidor.
// Un INSERT directo en `game_messages` con la clave secreta (service_role ya puede escribir en la tabla; sin SQL
// nuevo). `on conflict (game_id, version, seq) do nothing`: aunque se intentara dos veces, queda un solo mensaje.
// No toca el estado del chat (`game_chat`): el procesador solo trabaja con versiones posteriores a la 1.

import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { getServerSupabase } from "@/lib/supabase/server";
import { ChatStoreError } from "./store";
import { NewChatMessageSchema, type NewChatMessage } from "./schemas";
import { WELCOME_SEQ, WELCOME_VERSION } from "./welcome";

export interface WelcomeWriter {
  /** Guarda la bienvenida de `gameId` (una sola vez). Lanza `ChatStoreError` si no es válida o falla la BD. */
  insert(gameId: string, message: NewChatMessage): Promise<void>;
}

export function createWelcomeWriter(client: SupabaseClient): WelcomeWriter {
  return {
    async insert(gameId, message) {
      const checked = NewChatMessageSchema.safeParse(message);
      if (!checked.success || checked.data.version !== WELCOME_VERSION || checked.data.seq !== WELCOME_SEQ) {
        throw new ChatStoreError("invalid_data", "Mensaje de bienvenida no válido");
      }
      const { error } = await client
        .from("game_messages")
        .upsert({ game_id: gameId, ...checked.data }, { onConflict: "game_id,version,seq", ignoreDuplicates: true });
      if (error) {
        throw new ChatStoreError("database", error.code ? "Error de base de datos al guardar la bienvenida" : "Fallo de red al guardar la bienvenida", error.code || undefined);
      }
    },
  };
}

let writer: WelcomeWriter | null = null;

/** Con el cliente de servidor de la aplicación. */
export function getWelcomeWriter(): WelcomeWriter {
  writer ??= createWelcomeWriter(getServerSupabase());
  return writer;
}
