import { buildLickPrompt } from "./prompt";
import { parseLickJSON } from "./lick-json";
import { SSEParser } from "./sse";

export function requestLick(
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
  key: string | undefined,
  genre: Parameters<typeof buildLickPrompt>[0],
  signal = AbortSignal.timeout(25_000),
) {
  const res = await requestLick(key, buildLickPrompt(genre, 4), false, signal);
  if (!res.ok) throw new Error(`OpenRouter API error: ${res.status}`);
  const text = firstChoice(await res.json() as Completion)?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new Error("OpenRouter returned empty content");
  return parseLickJSON(text, 4);
}

// Ignore keepalives, usage frames and reasoning. EOF alone is not success.
export async function readLickStream(reader: ReadableStreamDefaultReader<Uint8Array>, onText: (text: string) => void) {
  const parser = new SSEParser();
  const decoder = new TextDecoder();
  let assembled = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error("OpenRouter stream ended before [DONE]");
    for (const line of parser.push(decoder.decode(value, { stream: true }))) {
      if (line === "[DONE]") return assembled;
      const delta = firstChoice(JSON.parse(line))?.delta?.content;
      if (typeof delta === "string" && delta) {
        assembled += delta;
        onText(delta);
      }
    }
  }
}
