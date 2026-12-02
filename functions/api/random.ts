import { buildLickPrompt } from "../_shared/prompt";
import { validateNotes } from "../_shared/parse";
import { parseLickJSON } from "../_shared/lick-json";
import { checkLick, describeIssues } from "../_shared/validate";
import { LICK_MODEL, LICK_MAX_TOKENS, LICK_THINKING } from "../_shared/lick-config";
import { SSE_HEADERS, sseData, sseDone, sseError, AnthropicSSEParser } from "../_shared/sse";
import type { CoordinatorNamespace } from "../_shared/coordinator";

interface Env {
  ANTHROPIC_API_KEY: string;
  LICK_STORE: KVNamespace;
  LICK_COORDINATOR?: CoordinatorNamespace;
}

const VALID_GENRES = new Set(["jazz", "blues", "funk", "rnb", "bossa"]);
const VALID_BARS = new Set([2, 4, 6, 8]);

const RATE_LIMIT_WINDOW_SEC = 60 * 60; // per hour

// Each fixed-window key maps to one Durable Object, whose storage transaction
// makes admission atomic across Pages isolates and edge locations.
export async function checkRateLimit(coordinator: CoordinatorNamespace | undefined, ip: string): Promise<boolean> {
  if (!coordinator) return true; // Binding absent (e.g. local dev) — fail open, don't block.
  try {
    const window = Math.floor(Date.now() / 1000 / RATE_LIMIT_WINDOW_SEC);
    const stub = coordinator.get(coordinator.idFromName(`rate-limit:${ip}:${window}`));
    const response = await stub.fetch("https://lick-coordinator/rate-limit/admit", { method: "POST" });
    return response.status !== 429;
  } catch (err) {
    console.error("Rate limiting check failed, failing open:", err);
    return true;
  }
}

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const ip = context.request.headers.get("cf-connecting-ip") || "unknown";
  if (!(await checkRateLimit(context.env.LICK_COORDINATOR, ip))) {
    return Response.json({ error: "Rate limit exceeded. Max 10 requests per hour." }, { status: 429 });
  }

  let genre: string | undefined;
  let bars: number | undefined;
  try {
    const body = (await context.request.json()) as { genre?: string; bars?: number };
    genre = body.genre;
    bars = body.bars;
  } catch {
    return Response.json({ error: "Invalid or missing JSON body" }, { status: 400 });
  }

  if (!genre || !VALID_GENRES.has(genre)) {
    return Response.json({ error: "Invalid genre. Must be one of: jazz, blues, funk, rnb, bossa" }, { status: 400 });
  }
  if (!bars || !VALID_BARS.has(bars)) {
    return Response.json({ error: "Invalid bars. Must be one of: 2, 4, 6, 8" }, { status: 400 });
  }

  const requestedBars = bars;
  const { system, user } = buildLickPrompt(genre as "jazz" | "blues" | "funk" | "rnb" | "bossa", requestedBars);

  // Abort the upstream request if the client disconnects.
  const abort = new AbortController();

  let upstream: Response;
  try {
    upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: abort.signal,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": context.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "prompt-caching-2024-07-31",
      },
      body: JSON.stringify({
        model: LICK_MODEL,
        max_tokens: LICK_MAX_TOKENS,
        thinking: LICK_THINKING,
        stream: true,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: user }],
      }),
    });
  } catch (err) {
    // Network failure before any streaming — return a real error status, the
    // same shape the non-streaming handler used to. (Parity with Vercel, which
    // also returns a 502 status when nothing has streamed yet.)
    console.error("Anthropic fetch failed:", err);
    return Response.json({ error: "Failed to generate lick" }, { status: 502 });
  }

  // Upstream errors before streaming also return a real status, not an SSE 200.
  if (!upstream.ok || !upstream.body) {
    const detail = upstream.body ? await upstream.text() : "no response body";
    console.error("Anthropic API error:", upstream.status, detail);
    return Response.json({ error: "Anthropic API error", status: upstream.status }, { status: 502 });
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const parser = new AnthropicSSEParser();
  let assembled = "";
  let completed = false;
  const reader = upstream.body.getReader();
  let closed = false;

  const stream = new ReadableStream({
    async start(controller) {
      const safeEnqueue = (s: string) => {
        if (!closed) controller.enqueue(encoder.encode(s));
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const line of parser.push(decoder.decode(value, { stream: true }))) {
            const event = JSON.parse(line) as { type?: string; delta?: { type?: string; text?: unknown } };
            if (event.type === "error") throw new Error("Anthropic stream returned an error");
            if (event.type === "message_stop") completed = true;
            const delta = event.type === "content_block_delta" && event.delta?.type === "text_delta" ? event.delta.text : null;
            if (typeof delta === "string" && delta) {
              assembled += delta;
              safeEnqueue(sseData(delta));
            }
          }
        }
        if (!completed) throw new Error("Anthropic stream ended before message_stop");
        // Validate the assembled JSON before declaring success.
        const parsed = parseLickJSON(assembled, requestedBars);
        const issues = checkLick(parsed, requestedBars);
        if (issues.fatal.length > 0 || issues.strict.length > 0) throw new Error(`Generated lick is unusable: ${describeIssues(issues)}`);
        validateNotes(parsed.notes, requestedBars);
        const id = `${new Date().toISOString().split("T")[0]}-${Date.now()}`;
        safeEnqueue(sseDone(id));
      } catch (err) {
        abort.abort();
        await reader.cancel().catch(() => undefined);
        console.error("Stream failed:", err);
        safeEnqueue(sseError("Failed to generate lick"));
      } finally {
        reader.releaseLock();
        if (!closed) controller.close();
      }
    },
    // Client disconnected: stop reading and abort the upstream generation.
    cancel(reason) {
      closed = true;
      abort.abort(reason);
      reader.cancel(reason).catch(() => { /* already closed */ });
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
};
