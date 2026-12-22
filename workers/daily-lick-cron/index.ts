import { generateDaily } from "../../functions/_shared/openrouter";
import { checkLick, describeIssues } from "../../functions/_shared/validate";
import { routeJamRoom } from "./jam-room";

export { JamRoom } from "./jam-room";

interface Env {
  JAM_ROOM?: Parameters<typeof routeJamRoom>[1];
  OPENROUTER_API_KEY: string;
  CRON_TRIGGER_TOKEN?: string;
  LICK_STORE: KVNamespace;
}

interface CoordinatorTransaction {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
}

interface CoordinatorStorage {
  transaction<T>(closure: (txn: CoordinatorTransaction) => Promise<T>): Promise<T>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAll(): Promise<void>;
}

interface DurableObjectStateLike {
  storage: CoordinatorStorage;
}

type Genre = "jazz" | "blues" | "funk" | "rnb" | "bossa";
const GENRES: Genre[] = ["jazz", "blues", "funk", "rnb", "bossa"];
const DAY_MS = 24 * 60 * 60 * 1000;
// Pointer to the most-recent lick, kept in sync with the day key so the Pages
// function can serve it stale-while-revalidate on a same-day cache miss.
const LATEST_KEY = "daily:latest";
const REFRESH_LOCK_TTL_MS = 60_000;
const RATE_LIMIT_MAX = 10;

interface RefreshLease {
  token: string;
  expiresAt: number;
}

// Pages Functions bind this class as an external Durable Object. A distinct
// object ID per daily key / IP-window makes the transactions below the single,
// strongly consistent admission point for cache refreshes and rate limits.
export class LickCoordinator {
  constructor(private readonly state: DurableObjectStateLike) {}

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;

    if (path === "/refresh/acquire") {
      const lease = await this.state.storage.transaction(async (txn) => {
        const current = await txn.get<RefreshLease>("refresh-lease");
        if (current && current.expiresAt > Date.now()) return undefined;
        const next = { token: crypto.randomUUID(), expiresAt: Date.now() + REFRESH_LOCK_TTL_MS };
        await txn.put("refresh-lease", next);
        return next;
      });
      return lease ? Response.json(lease) : new Response(null, { status: 409 });
    }

    if (path === "/refresh/release") {
      const token = request.headers.get("X-Lick-Lease-Token");
      await this.state.storage.transaction(async (txn) => {
        const current = await txn.get<RefreshLease>("refresh-lease");
        if (current?.token === token) await txn.delete("refresh-lease");
      });
      return new Response(null, { status: 204 });
    }

    if (path === "/rate-limit/admit") {
      // Callers with a tighter budget (paid band beds) pass their own ceiling and window.
      const query = new URL(request.url).searchParams;
      const max = Number(query.get("max")) || RATE_LIMIT_MAX;
      const hours = Number(query.get("hours")) || 2;
      const admitted = await this.state.storage.transaction(async (txn) => {
        const current = (await txn.get<number>("count")) ?? 0;
        if (current >= max) return false;
        await txn.put("count", current + 1);
        return true;
      });
      // Clean up once the caller's window (named in this object's id) is over.
      if (admitted) await this.state.storage.setAlarm(Date.now() + hours * 60 * 60 * 1000);
      return new Response(null, { status: admitted ? 204 : 429 });
    }

    return new Response("Not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.state.storage.deleteAll();
  }
}

function getDayKey(date = new Date()): string {
  return date.toISOString().split("T")[0];
}

function pickGenre(now = new Date()): Genre {
  // Deterministic from day-of-year so it rotates predictably
  const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 0));
  const dayOfYear = Math.floor((now.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
  return GENRES[dayOfYear % GENRES.length];
}

// Only publish a playable, on-grid lick. Bound retries within the 15-minute cron window.
async function generateDailyLick(genre: Genre, env: Env, dayKey: string) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const lick = await generateDaily(env.OPENROUTER_API_KEY, genre, AbortSignal.timeout(150_000));
      const issues = checkLick(lick, 4);
      if (issues.fatal.length === 0 && issues.strict.length === 0) return { ...lick, id: dayKey };
      console.warn(`Daily lick attempt ${attempt} failed validation: ${describeIssues(issues)}`);
    } catch (err) {
      console.error(`Daily lick attempt ${attempt} failed: ${err}`);
    }
  }
  throw new Error("No valid daily lick after generation attempts");
}

export default {
  // Runs before midnight UTC so the lick is ready before Pages starts serving the new day.
  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    const tomorrow = new Date(Date.now() + DAY_MS);
    const dayKey = getDayKey(tomorrow);
    const genre = pickGenre(tomorrow);
    console.log(`Generating daily lick: date=${dayKey} genre=${genre}`);

    const lick = await generateDailyLick(genre, env, dayKey);
    const key = `daily:${dayKey}`;
    const payload = JSON.stringify(lick);

    await env.LICK_STORE.put(key, payload, {
      expirationTtl: 90000, // ~25 hours, auto-expires after tomorrow
    });
    await env.LICK_STORE.put(LATEST_KEY, payload, { expirationTtl: 90000 });

    console.log(`Daily lick stored: key=${key}`);
  },

  // Also handle HTTP requests so we can manually trigger for testing
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Pages reaches rooms through its JAM_ROOM binding; this route serves them
    // from the worker itself (`wrangler dev`, or the workers.dev host).
    if (url.pathname.startsWith("/api/room/")) return routeJamRoom(request, env.JAM_ROOM);
    if (url.pathname === "/trigger" && request.method === "POST") {
      if (!env.CRON_TRIGGER_TOKEN || request.headers.get("Authorization") !== `Bearer ${env.CRON_TRIGGER_TOKEN}`) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      const dayKey = getDayKey();
      const genre = pickGenre();
      let lick: unknown;
      try {
        lick = await generateDailyLick(genre, env, dayKey);
      } catch (err) {
        console.error("Manual daily generation failed:", err);
        return Response.json({ error: "Failed to generate daily lick" }, { status: 502 });
      }
      const key = `daily:${dayKey}`;
      const payload = JSON.stringify(lick);
      await env.LICK_STORE.put(key, payload, { expirationTtl: 90000 });
      await env.LICK_STORE.put(LATEST_KEY, payload, { expirationTtl: 90000 });
      return Response.json({ ok: true, key, genre });
    }
    return new Response("Lick of the Day cron worker", { status: 200 });
  },
};
