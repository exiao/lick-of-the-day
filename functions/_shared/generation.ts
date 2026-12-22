import { buildLickPrompt } from "./prompt";
import { parseLickJSON } from "./lick-json";
import { SSEParser } from "./sse";
import { checkLick } from "./validate";

type Keys = { LICK_PROXY_KEY?: string; OPENROUTER_API_KEY?: string };
type Prompt = ReturnType<typeof buildLickPrompt>;

async function opus(key: string, prompt: Prompt, stream: boolean, signal: AbortSignal) {
  const res = await fetch("https://proxy.getbloom.app/v1/messages", {
    method: "POST",
    redirect: "error",
    signal,
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      "x-proxy-api-key": key.trim(),
    },
    body: JSON.stringify({
      model: "claude-opus-5-6",
      max_tokens: stream ? 24000 : 8192,
      stream,
      system: prompt.system,
      messages: [{ role: "user", content: prompt.user }],
    }),
  });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new Error("Opus unavailable");
  }
  return res;
}

function ember(
  key: string | undefined,
  { system, user }: ReturnType<typeof buildLickPrompt>,
  stream: boolean,
  signal: AbortSignal,
) {
  if (!key?.trim()) throw new Error("Missing OPENROUTER_API_KEY");
  return fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    redirect: "error",
    signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key.trim()}` },
    body: JSON.stringify({
      model: "meta/muse-ember-1.1",
      reasoning: { effort: "low", exclude: true },
      max_tokens: stream ? 24000 : 8192,
      stream,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
}

type Completion = {
  error?: unknown;
  choices?: {
    finish_reason?: string | null;
    message?: { content?: unknown };
    delta?: { content?: unknown };
  }[];
};

function firstChoice(data: Completion) {
  const choice = data.choices?.[0];
  if (data.error || (choice?.finish_reason && choice.finish_reason !== "stop")) {
    throw new Error("OpenRouter generation failed");
  }
  return choice;
}

export async function generateDaily(
  keys: Keys,
  genre: Parameters<typeof buildLickPrompt>[0],
  scheduled = false,
) {
  const prompt = buildLickPrompt(genre, 4);
  const deadline = AbortSignal.timeout(scheduled ? 150_000 : 25_000);
  if (keys.LICK_PROXY_KEY?.trim()) {
    try {
      const res = await opus(keys.LICK_PROXY_KEY, prompt, false, AbortSignal.timeout(scheduled ? 90_000 : 16_000));
      const data = await res.json() as { stop_reason: string; content: {type: string; text: string}[] };
      if (data.stop_reason !== "end_turn") throw new Error("Incomplete Opus output");
      const text = data.content.filter(part => part.type === "text").map(part => part.text).join("");
      const lick = parseLickJSON(text, 4);
      const issues = checkLick(lick, 4);
      if (!issues.fatal.length && !issues.strict.length) return lick;
    } catch {
      // Never log vendor payloads or request headers.
    }
    console.warn("Opus daily generation failed validation or was unavailable. Trying OpenRouter.");
  }
  const res = await ember(keys.OPENROUTER_API_KEY, prompt, false, deadline);
  if (!res.ok) throw new Error(`OpenRouter API error: ${res.status}`);
  const text = firstChoice(await res.json() as Completion)?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("OpenRouter returned empty content");
  return parseLickJSON(text, 4);
}

export async function requestLick(keys: Keys, prompt: Prompt, signal: AbortSignal) {
  if (keys.LICK_PROXY_KEY?.trim()) {
    try {
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
      const response = await opus(keys.LICK_PROXY_KEY, prompt, true, bounded);
      return {
        response,
        retry: () => {
          signal.throwIfAborted();
          return ember(keys.OPENROUTER_API_KEY, prompt, true, signal);
        },
      };
    } catch {
      signal.throwIfAborted();
    }
  }
  return { response: await ember(keys.OPENROUTER_API_KEY, prompt, true, signal), retry: undefined };
}

// Ignore keepalives, usage frames and reasoning. EOF alone is not success.
async function readStream(reader: ReadableStreamDefaultReader<Uint8Array>, onText: (text: string) => void, proxy: boolean) {
  const parser = new SSEParser();
  const decoder = new TextDecoder();
  let assembled = "";
  let ended = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error("Incomplete music stream");
    for (const line of parser.push(decoder.decode(value, { stream: true }))) {
      if (proxy) {
        const event = JSON.parse(line);
        if (event.type === "error") throw new Error("Opus stream failed");
        if (event.type === "message_delta") ended = event.delta?.stop_reason === "end_turn";
        if (event.type === "message_stop") {
          if (!ended) throw new Error("Incomplete Opus output");
          return assembled;
        }
        if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
          assembled += event.delta.text;
          onText(event.delta.text);
        }
        continue;
      }
      if (line === "[DONE]") return assembled;
      const delta = firstChoice(JSON.parse(line))?.delta?.content;
      if (typeof delta === "string" && delta) {
        assembled += delta;
        onText(delta);
      }
    }
  }
}

// Once a note has reached the client, never splice in a second composition.
export async function readLickStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onText: (text: string) => void,
  retry?: () => Promise<Response>,
) {
  if (!retry) return readStream(reader, onText, false);
  let sent = false;
  try {
    const text = await readStream(reader, delta => {
      sent = true;
      onText(delta);
    }, true);
    if (sent) return text;
  } catch (error) {
    if (sent) throw error;
  }
  await reader.cancel().catch(() => undefined);
  const fallback = await retry();
  if (!fallback.ok || !fallback.body) throw new Error("OpenRouter stream unavailable");
  return readStream(fallback.body.getReader(), onText, false);
}
