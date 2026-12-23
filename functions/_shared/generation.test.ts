import { afterEach, expect, it, vi } from "vitest";
import { FALLBACK_LICK } from "./fallback";
import { generateDaily, readLickStream, requestLick } from "./generation";
import { buildLickPrompt } from "./prompt";

const keys = { LICK_PROXY_KEY: "private", OPENROUTER_API_KEY: "backup" };
const text = JSON.stringify(FALLBACK_LICK);
const opus = (value: string) => Response.json({ stop_reason: "end_turn", content: [{ type: "text", text: value }] });
const ember = () => Response.json({ choices: [{ message: { content: text } }] });
const frames = (...items: unknown[]) => new Response(items.map(item =>
  "data: " + (item === "[DONE]" ? item : JSON.stringify(item)) + "\n\n").join(""));
const delta = { type: "content_block_delta", delta: { type: "text_delta", text } };
const prompt = buildLickPrompt("jazz", 4);

afterEach(() => { vi.unstubAllGlobals(); });

it("uses Claude Opus 5.6 on the proxy before spending on OpenRouter", async () => {
  const send = vi.fn().mockResolvedValue(opus(text));
  vi.stubGlobal("fetch", send);
  expect(await generateDaily(keys, "jazz")).toMatchObject({ notes: FALLBACK_LICK.notes });
  expect(send).toHaveBeenCalledTimes(1);
  const [url, options] = send.mock.calls[0];
  expect(url).toBe("https://proxy.getbloom.app/v1/messages");
  expect(options.headers["x-proxy-api-key"]).toBe("private");
  expect(options.headers.Authorization).toBeUndefined();
  expect(options.redirect).toBe("error");
  expect(JSON.parse(options.body)).toMatchObject({ model: "claude-opus-5-6", stream: false });
});

it.each([new Response(null, { status: 503 }), opus("{}"), opus("invalid")])(
  "rejects unusable primary responses before daily publication", async response => {
    const send = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce(ember());
    vi.stubGlobal("fetch", send);
    await generateDaily(keys, "jazz", true);
    const [url, options] = send.mock.calls[1];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(options.headers.Authorization).toBe("Bearer backup");
    expect(options.headers["x-proxy-api-key"]).toBeUndefined();
  },
);

it("streams only Opus text and checks for a completed turn", async () => {
  const send = vi.fn().mockResolvedValue(frames(
    { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hidden" } },
    delta, { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" },
  ));
  vi.stubGlobal("fetch", send);
  const { response, retry } = await requestLick(keys, prompt, new AbortController().signal);
  const emit = vi.fn();
  expect(await readLickStream(response.body!.getReader(), emit, retry)).toBe(text);
  expect(emit).toHaveBeenCalledExactlyOnceWith(text);
});

it("recovers an early stream error via OpenRouter", async () => {
  const send = vi.fn().mockResolvedValueOnce(frames({ type: "error" }))
    .mockResolvedValueOnce(frames({ choices: [{ delta: { content: text } }] }, "[DONE]"));
  vi.stubGlobal("fetch", send);
  const { response, retry } = await requestLick(keys, prompt, new AbortController().signal);
  expect(await readLickStream(response.body!.getReader(), vi.fn(), retry)).toBe(text);
  expect(send).toHaveBeenCalledTimes(2);
});

it("does not splice a second lick into a partial stream", async () => {
  const retry = vi.fn();
  await expect(readLickStream(frames(delta, { type: "message_stop" }).body!.getReader(), vi.fn(), retry))
    .rejects.toThrow("Incomplete");
  expect(retry).not.toHaveBeenCalled();
});
