import { afterEach, expect, it, vi } from "vitest";
import daily from "../../api/daily";
import random from "../../api/random";
import { FALLBACK_LICK } from "../_shared/fallback";

function response() {
  return {
    on: vi.fn(),
    off: vi.fn(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    writeHead: vi.fn(),
    write: vi.fn(),
    end: vi.fn(),
  };
}

const request = { method: "POST", headers: {}, body: { genre: "jazz", bars: 4 } };
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("serves the generated Vercel daily lick with the server's date", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", "test");
  const content = JSON.stringify({ ...FALLBACK_LICK, title: "Generated" });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content } }] })));
  const res = response();
  await daily({ method: "GET" } as never, res as never);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
    title: "Generated", id: new Date().toISOString().slice(0, 10),
  }));
});

it("keeps Vercel random failures before the first delta as HTTP errors", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", "");
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const res = response();
  await random(request as never, res as never);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(502);
  expect(res.writeHead).not.toHaveBeenCalled();
});

it.each([true, false])("translates Vercel stream termination to SSE (complete=%s)", async (complete) => {
  vi.stubEnv("OPENROUTER_API_KEY", "test");
  const content = JSON.stringify(FALLBACK_LICK);
  const frame = JSON.stringify({ choices: [{ delta: { content, reasoning: "private" } }] });
  const frames = `: OPENROUTER PROCESSING\n\ndata: ${frame}\n\n` + (complete ? "data: [DONE]\n\n" : "");
  const fetchMock = vi.fn().mockResolvedValue(new Response(frames));
  vi.stubGlobal("fetch", fetchMock);
  const res = response();
  await random(request as never, res as never);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
  expect(init.headers.Authorization).toBe("Bearer test");
  expect(JSON.parse(init.body)).toMatchObject({ model: "meta/muse-ember-1.1", stream: true });
  expect(res.write.mock.calls[0][0]).toBe(`data: ${JSON.stringify({ text: content })}\n\n`);
  expect(res.write.mock.calls[1][0]).toMatch(complete ? /^event: done/ : /^event: error/);
  expect(res.end).toHaveBeenCalledOnce();
});
