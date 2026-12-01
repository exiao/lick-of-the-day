import { ROOM_ID } from "../../_shared/jam";
import type { CoordinatorNamespace } from "../../_shared/coordinator";

interface Env {
  JAM_ROOM?: CoordinatorNamespace;
}

// WebSocket entry for a jam room: hand the upgrade to that room's Durable
// Object (the JamRoom class in workers/daily-lick-cron).
export const onRequestGet: PagesFunction<Env> = async ({ request, params, env }) => {
  const id = typeof params.id === "string" ? params.id : "";
  if (!ROOM_ID.test(id)) return new Response("Unknown room", { status: 404 });
  if (!env.JAM_ROOM) return new Response("Jam rooms are not configured", { status: 503 });
  return env.JAM_ROOM.get(env.JAM_ROOM.idFromName(id)).fetch(request);
};
