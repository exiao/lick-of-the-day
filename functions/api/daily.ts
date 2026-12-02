import { buildLickPrompt } from "../_shared/prompt";
import { FALLBACK_LICK } from "../_shared/fallback";
import { validateNotes } from "../_shared/parse";
import { parseLickJSON, replyText } from "../_shared/lick-json";
import { checkLick, describeIssues } from "../_shared/validate";
import { LICK_MODEL, LICK_MAX_TOKENS, LICK_THINKING } from "../_shared/lick-config";
import type { CoordinatorNamespace } from "../_shared/coordinator";

interface Env {
  ANTHROPIC_API_KEY: string;
  LICK_STORE: KVNamespace;
  LICK_COORDINATOR?: CoordinatorNamespace;
}

type Genre = "jazz" | "blues" | "funk" | "rnb" | "bossa";
const GENRES: Genre[] = ["jazz", "blues", "funk", "rnb", "bossa"];

// Pointer to the most-recent successfully-generated lick, independent of the
// day key. Lets us serve a (possibly stale) lick instantly while today's is
// regenerated in the background — stale-while-revalidate.
const LATEST_KEY = "daily:latest";
const RETRY_DELAY_SEC = 300;
const retryKey = (dayKey: string) => `daily:retry-after:${dayKey}`;

function getDayOfYear(date: Date): number {
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  return Math.floor((date.getTime() - start) / 86400000);
}

function getTodayKey(): string {
  return new Date().toISOString().split("T")[0];
}

// Seconds until the next UTC midnight — how long today's lick stays fresh.
function secondsUntilMidnightUTC(): number {
  const now = new Date();
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.floor((midnight - now.getTime()) / 1000));
}

function jsonResponse(body: unknown, cacheControl: string, extra?: Record<string, string>): Response {
  return Response.json(body, {
    headers: { "Cache-Control": cacheControl, ...(extra ?? {}) },
  });
}

function readCachedLick(raw: string) {
  try {
    const lick: unknown = JSON.parse(raw);
    if (!lick || typeof lick !== "object" || !("id" in lick) || typeof lick.id !== "string") return null;
    const issues = checkLick(lick, 4);
    if (issues.fatal.length > 0 || issues.strict.length > 0) return null;
    return lick;
  } catch (err) {
    console.warn("Ignoring malformed daily cache:", err);
    return null;
  }
}

async function generateAndCacheDailyLick(env: Env, dayKey: string): Promise<Record<string, unknown>> {
  try {
    const genre = GENRES[getDayOfYear(new Date(`${dayKey}T00:00:00Z`)) % GENRES.length];
    const { system, user } = buildLickPrompt(genre, 4);

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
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
    const parsed = parseLickJSON(replyText(data.content), 4);
    const issues = checkLick(parsed, 4);
    if (issues.fatal.length > 0 || issues.strict.length > 0) {
      throw new Error(`Generated lick is unusable: ${describeIssues(issues)}`);
    }
    validateNotes(parsed.notes, 4);
    const lick = { ...parsed, id: dayKey };
    if (env.LICK_STORE) {
      const payload = JSON.stringify(lick);
      await env.LICK_STORE.put(`daily:${dayKey}`, payload, { expirationTtl: 90000 });
      if (dayKey === getTodayKey()) {
        await env.LICK_STORE.put(LATEST_KEY, payload, { expirationTtl: 90000 });
      }
    }
    return lick;
  } catch (err) {
    try {
      await env.LICK_STORE?.put(retryKey(dayKey), String(Date.now() + RETRY_DELAY_SEC * 1000), { expirationTtl: RETRY_DELAY_SEC });
    } catch (cacheError) {
      console.warn("Could not record daily retry cooldown:", cacheError);
    }
    throw err;
  }
}

async function requestCoordinator(env: Env, key: string, path: string, init?: RequestInit): Promise<Response | undefined> {
  if (!env.LICK_COORDINATOR) return undefined;
  try {
    const stub = env.LICK_COORDINATOR.get(env.LICK_COORDINATOR.idFromName(key));
    return await stub.fetch(`https://lick-coordinator${path}`, { method: "POST", ...init });
  } catch (err) {
    console.error("Daily-lick coordinator request failed:", err);
    return undefined;
  }
}

async function acquireRefresh(env: Env, kvKey: string): Promise<string | undefined> {
  const response = await requestCoordinator(env, `refresh:${kvKey}`, "/refresh/acquire");
  if (!response?.ok) return undefined;
  return (await response.json() as { token: string }).token;
}

async function releaseRefresh(env: Env, kvKey: string, token: string): Promise<void> {
  await requestCoordinator(env, `refresh:${kvKey}`, "/refresh/release", { headers: { "X-Lick-Lease-Token": token } });
}

// ponytail: runs under waitUntil, which ends about 30 s after the response, so a
// slow generation can be cut off and retried on a later request. The cron is the
// primary writer; give this path a faster model if it ever has to carry the load.
async function refreshDailyLick(env: Env, kvKey: string, token: string): Promise<void> {
  try {
    const dayKey = kvKey.slice("daily:".length);
    await generateAndCacheDailyLick(env, dayKey);
  } catch (err) {
    console.error("Background daily-lick refresh failed:", err);
  } finally {
    await releaseRefresh(env, kvKey, token);
  }
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const dayKey = getTodayKey();
  const kvKey = `daily:${dayKey}`;
  const cacheControl = () => dayKey === getTodayKey()
    ? `public, max-age=${secondsUntilMidnightUTC()}, must-revalidate`
    : "no-store";

  let coolingDown = false;
  if (context.env.LICK_STORE) {
    // Fresh hit: today's lick exists (cron pre-generated it, or a prior request
    // did). Serve instantly and let it cache until the next UTC midnight.
    const cached = await context.env.LICK_STORE.get(kvKey);
    if (cached) {
      const lick = readCachedLick(cached);
      if (lick?.id === dayKey) {
        return jsonResponse(lick, cacheControl());
      }
    }

    // Miss on today's key: serve the newest lick we have (yesterday's, or
    // whatever the latest pointer holds) INSTANTLY, and regenerate today's in
    // the background. Classic stale-while-revalidate — no blocking cold path.
    coolingDown = Number(await context.env.LICK_STORE.get(retryKey(dayKey))) > Date.now();
    const stale = await context.env.LICK_STORE.get(LATEST_KEY);
    if (stale) {
      const lick = readCachedLick(stale);
      if (lick && lick.id <= dayKey) {
        const token = coolingDown ? undefined : await acquireRefresh(context.env, kvKey);
        if (!coolingDown && (token || !context.env.LICK_COORDINATOR)) {
          context.waitUntil(refreshDailyLick(context.env, kvKey, token ?? ""));
        }
        return jsonResponse(lick, "no-store", { "X-Lick-Cache": coolingDown ? "stale" : "stale-revalidating" });
      }
    }
  }

  if (coolingDown) return jsonResponse(FALLBACK_LICK, "no-store", { "X-Lick-Cache": "fallback" });

  // True cold start: no cached lick anywhere (first request ever, or KV
  // unavailable). Block and generate on demand.
  const token = await acquireRefresh(context.env, kvKey);
  if (context.env.LICK_COORDINATOR && !token) {
    return jsonResponse(FALLBACK_LICK, "no-store", { "X-Lick-Cache": "fallback" });
  }
  try {
    const lick = await generateAndCacheDailyLick(context.env, dayKey);
    return jsonResponse(
      lick,
      cacheControl(),
    );
  } catch (err) {
    console.error("Failed to generate daily lick:", err);
    // Keep the fallback uncached; the retry marker bounds failed generation attempts.
    return jsonResponse(FALLBACK_LICK, "no-store", { "X-Lick-Cache": "fallback" });
  } finally {
    if (token) await releaseRefresh(context.env, kvKey, token);
  }
};
