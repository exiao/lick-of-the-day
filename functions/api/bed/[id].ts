import { BED_ID } from "../../_shared/bed";

interface Env {
  LICK_STORE: KVNamespace;
}

// The audio of a generated band bed (see ../bed.ts).
export const onRequestGet: PagesFunction<Env> = async ({ params, env }) => {
  const id = typeof params.id === "string" ? params.id : "";
  if (!BED_ID.test(id)) return new Response("Unknown bed", { status: 404 });
  const bytes = await env.LICK_STORE.get(`bed:${id}`, "arrayBuffer");
  if (!bytes) return new Response("Unknown bed", { status: 404 });
  return new Response(bytes, {
    headers: { "Content-Type": "audio/mpeg", "Cache-Control": "public, max-age=86400, immutable" },
  });
};
