import { buildLickPrompt } from "../../functions/_shared/prompt";
import { parseLickJSON, replyText } from "../../functions/_shared/lick-json";
import { checkLick, describeIssues } from "../../functions/_shared/validate";
import {
  LICK_MODEL,
  LICK_MAX_TOKENS,
  LICK_THINKING,
  LICK_TIMEOUT_MS,
  GROK_MODEL,
  GROK_MAX_TOKENS,
} from "../../functions/_shared/lick-config";
import { routeJamRoom } from "./jam-room";

export { JamRoom } from "./jam-room";

interface Env {
  JAM_ROOM?: Parameters<typeof routeJamRoom>[1];
  ANTHROPIC_API_KEY: string;
  XAI_API_KEY: string;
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
// Grok normally takes about 145s; cap a stalled request well below the cron's
// 15-minute wall-time so generateDailyLick can still fall back to Haiku.
const GROK_TIMEOUT_MS = 5 * 60 * 1000;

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

// Haiku via Anthropic. Fast (~8s); used as the cron fallback and for all
// user-facing paths (daily.ts cold-start, random.ts).
async function generateWithHaiku(genre: Genre, apiKey: string, dayKey: string): Promise<unknown> {
  const { system, user } = buildLickPrompt(genre, 4);

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(LICK_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "prompt-caching-2024-07-31",
    },
    body: JSON.stringify({
      model: LICK_MODEL,
      max_tokens: LICK_MAX_TOKENS,
      thinking: LICK_THINKING,
      system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: user }],
    }),
  });

  if (!res.ok) {
    throw new Error(`Anthropic API error: ${res.status} ${await res.text()}`);
  }

  const data = (await res.json()) as { content: { type: string; text?: string }[] };
  // id goes LAST so the UTC-date key always wins over any id the model emitted
  // in its JSON (main's daily-cache keying depends on this).
  return { ...parseLickJSON(replyText(data.content), 4), id: dayKey };
}

// Grok 4.5 via xAI's OpenAI-compatible chat/completions. Best musical quality
// (see lick-config note) but ~145s/call due to uncappable reasoning — only
// acceptable here in the midnight cron where no user waits.
async function generateWithGrok(genre: Genre, apiKey: string, dayKey: string): Promise<unknown> {
  const { system, user } = buildLickPrompt(genre, 4);

  const res = await fetch("https://api.x.ai/v1/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(GROK_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: GROK_MODEL,
      max_tokens: GROK_MAX_TOKENS,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });

  if (!res.ok) {
    throw new Error(`xAI API error: ${res.status} ${await res.text()}`);
  }

  const data = (await res.json()) as { choices: { message: { content: string } }[] };
  const rawText = data.choices[0]?.message?.content ?? "";
  if (!rawText.trim()) {
    throw new Error("xAI API returned empty content that cannot be parsed as JSON.");
  }
  return { ...parseLickJSON(rawText, 4), id: dayKey };
}

// Generate the daily lick: prefer grok for quality, then haiku (twice). Each
// candidate must pass checkLick's fatal AND strict tiers, so an off-grid lick
// (notes not filling the bars, ABC disagreeing with the notes) is regenerated
// instead of cached for every visitor. Failed runs preserve the previous cache.
async function generateDailyLick(genre: Genre, env: Env, dayKey: string): Promise<unknown> {
  const attempts: Array<[string, () => Promise<unknown>]> = [];
  if (env.XAI_API_KEY) {
    attempts.push(["grok", () => generateWithGrok(genre, env.XAI_API_KEY, dayKey)]);
  } else {
    console.warn("XAI_API_KEY not set; using haiku for daily lick");
  }
  attempts.push(["haiku", () => generateWithHaiku(genre, env.ANTHROPIC_API_KEY, dayKey)]);
  attempts.push(["haiku retry", () => generateWithHaiku(genre, env.ANTHROPIC_API_KEY, dayKey)]);

  for (const [name, generate] of attempts) {
    let lick: unknown;
    try {
      lick = await generate();
    } catch (err) {
      console.error(`${name} generation failed: ${err}`);
      continue;
    }
    const issues = checkLick(lick, 4);
    if (issues.fatal.length === 0 && issues.strict.length === 0) return lick;
    console.warn(`${name} lick failed validation: ${describeIssues(issues)}`);
  }
  throw new Error("No valid daily lick after generation attempts");
}

export default {
  // Runs before midnight UTC so Grok is ready before Pages starts serving the new day.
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
