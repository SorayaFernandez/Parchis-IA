import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { createWelcomeWriter } = await import("../welcomeStore");
const { ChatStoreError } = await import("../store");

const GAME = "0b6c3f6e-2f0a-4c3b-9d7e-1a2b3c4d5e6f";
const message = { version: 1, seq: 0, character_id: "ai-blue", trigger: "ambient" as const, reply_to_seq: null, text: "¡Hola a todos!", source: "local" as const };

function fakeClient(error: { code?: string; message: string } | null = null) {
  const calls: unknown[][] = [];
  const client = { from: (table: string) => ({ upsert: async (...args: unknown[]) => (calls.push([table, ...args]), { error }) }) };
  return { client: client as unknown as SupabaseClient, calls };
}

describe("guardar la bienvenida", () => {
  it("un INSERT en game_messages que ignora un duplicado de (game_id, version, seq)", async () => {
    const { client, calls } = fakeClient();
    await createWelcomeWriter(client).insert(GAME, message);
    expect(calls).toEqual([["game_messages", { game_id: GAME, ...message }, { onConflict: "game_id,version,seq", ignoreDuplicates: true }]]);
  });

  it("solo la versión 1 y seq 0, con un mensaje válido; si no, no escribe", async () => {
    for (const bad of [{ ...message, version: 2 }, { ...message, seq: 1 }, { ...message, character_id: "human" }, { ...message, text: "" }]) {
      const { client, calls } = fakeClient();
      await expect(createWelcomeWriter(client).insert(GAME, bad as never)).rejects.toMatchObject({ kind: "invalid_data" });
      expect(calls).toHaveLength(0);
    }
  });

  it("fallo de la base de datos: ChatStoreError sin el mensaje técnico", async () => {
    const { client } = fakeClient({ code: "42501", message: "permission denied for table game_messages" });
    const error = await createWelcomeWriter(client).insert(GAME, message).catch((e) => e);
    expect(error).toBeInstanceOf(ChatStoreError);
    expect(error).toMatchObject({ kind: "database", code: "42501" });
    expect(error.message).not.toContain("permission");
  });
});

describe("bienvenida: un solo punto de escritura y sin LLM", () => {
  it("solo POST /api/games (crear la partida) la escribe: recargar, otras pestañas o el chat nunca", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join, relative } = await import("node:path");
    const root = join(process.cwd(), "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name) && !path.includes("__tests__")) files.push(path);
      }
    };
    walk(root);
    const writers = files.filter((f) => /from "@\/lib\/chat\/welcomeStore"|from "\.\/welcomeStore"/.test(readFileSync(f, "utf8")));
    expect(writers.map((f) => relative(root, f))).toEqual(["app/api/games/route.ts"]);
    // Ni el módulo de las frases, ni su escritura, ni la ruta usan el LLM o Upstash.
    for (const f of ["lib/chat/welcome.ts", "lib/chat/welcomeStore.ts", "app/api/games/route.ts"]) {
      const imports = readFileSync(join(root, f), "utf8").split("\n").filter((l) => /^import\b/.test(l)).join("\n");
      expect(imports, f).not.toMatch(/llm|gateway|upstash|ratelimit|moveSelector|chat\/schedule|chat\/service/i);
    }
  });
});
