import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "./index";
import { FALLBACK_LICK } from "../../functions/_shared/fallback";

// A lick that passes checkLick (fatal + strict), serialized as model output.
const VALID = JSON.stringify(FALLBACK_LICK);
// Playable but off-grid: one note dropped, so notes no longer fill 4 bars and
// no longer match the ABC.
const OFF_GRID = JSON.stringify({ ...FALLBACK_LICK, title: "Off grid", notes: FALLBACK_LICK.notes.slice(1) });
const reply = (content: string) => Response.json({ choices: [{ message: { content } }] });
const ENV = (put: ReturnType<typeof vi.fn>) => ({
  CRON_TRIGGER_TOKEN: "trigger-token",
  OPENROUTER_API_KEY: "router-key",
  LICK_STORE: { put },
}) as never;
const trigger = () => new Request("https://cron.test/trigger", { method: "POST", headers: { Authorization: "Bearer trigger-token" } });

describe("daily lick cron worker", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([undefined, "wrong-token"])("denies an unauthorized trigger before calling providers (%s)", async (token) => {
    const put = vi.fn();
    const fetchMock = vi.fn(async () => reply(VALID));
    vi.stubGlobal("fetch", fetchMock);
    const response = await worker.fetch(new Request("https://cron.test/trigger", {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }), ENV(put));
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("retries with a descriptive error when OpenRouter returns empty content", async () => {
    const put = vi.fn().mockResolvedValue(undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "" } }] }))
      .mockResolvedValueOnce(reply(VALID));
    vi.stubGlobal("fetch", fetchMock);

    const response = await worker.fetch(trigger(), ENV(put));

    expect(response.status).toBe(200);
    // Two writes: the daily:<date> key and the daily:latest pointer (added when
    // the cron worker adopted main's stale-while-revalidate pointer scheme).
    expect(put).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("OpenRouter returned empty content"));
  });

  it("bounds the OpenRouter request so a stalled provider can be retried", async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(VALID));
    vi.stubGlobal("fetch", fetchMock);

    await worker.fetch(trigger(), ENV(vi.fn().mockResolvedValue(undefined)));

    expect(fetchMock).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/chat/completions",
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        headers: expect.objectContaining({ Authorization: "Bearer router-key" }),
      }),
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ model: "meta/muse-ember-1.1", stream: false });
  });

  it("pre-generates tomorrow's key before the UTC day boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T23:45:00.000Z"));
    const put = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(JSON.stringify({ ...FALLBACK_LICK, id: "model-id" }))));

    await worker.scheduled({} as never, {
      CRON_TRIGGER_TOKEN: "trigger-token",
      OPENROUTER_API_KEY: "router-key",
      LICK_STORE: { put },
    } as never, {} as never);

    expect(put).toHaveBeenNthCalledWith(
      1,
      "daily:2026-07-17",
      expect.stringContaining('"id":"2026-07-17"'),
      expect.any(Object),
    );
  });

  it("regenerates when the lick is off-grid", async () => {
    const put = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(reply(OFF_GRID))
      .mockResolvedValueOnce(reply(VALID));
    vi.stubGlobal("fetch", fetchMock);

    await worker.fetch(trigger(), ENV(put));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[0][1]).toContain(`"title":"${FALLBACK_LICK.title}"`);
  });

  it("does not overwrite cached music when no manual generation attempt is fully valid", async () => {
    const put = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(reply('{"title":"no notes"}'))
      .mockResolvedValueOnce(reply(OFF_GRID))
      .mockResolvedValueOnce(reply(OFF_GRID));
    vi.stubGlobal("fetch", fetchMock);

    const response = await worker.fetch(trigger(), ENV(put));

    expect(response.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(put).not.toHaveBeenCalled();
  });

  it("fails the scheduled run without overwriting cached music when every attempt is unplayable", async () => {
    const put = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(reply('{"title":"no notes"}'))
      .mockResolvedValue(reply('{"title":"no notes"}')));

    await expect(worker.scheduled({} as never, ENV(put), {} as never)).rejects.toThrow('No valid daily lick');
    expect(put).not.toHaveBeenCalled();
  });
});
