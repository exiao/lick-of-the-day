import { afterEach, describe, expect, it, vi } from "vitest";
import { LickCoordinator } from "../../workers/daily-lick-cron/index";
import type { CoordinatorNamespace } from "../_shared/coordinator";
import { onRequestPost } from "./bed";
import { onRequestGet } from "./bed/[id]";

// The real coordinator (one object per name, as on Cloudflare) over in-memory storage.
function coordinators(): CoordinatorNamespace {
  const objects = new Map<string, LickCoordinator>();
  const storage = () => {
    const values = new Map<string, unknown>();
    let tail: Promise<unknown> = Promise.resolve();
    return {
      transaction: <T>(run: (txn: { get<U>(k: string): Promise<U | undefined>; put<U>(k: string, v: U): Promise<void>; delete(k: string): Promise<boolean> }) => Promise<T>) => {
        const op = tail.then(() => run({
          get: async <U>(k: string) => values.get(k) as U | undefined,
          put: async <U>(k: string, v: U) => { values.set(k, v); },
          delete: async (k: string) => values.delete(k),
        }));
        tail = op.catch(() => undefined);
        return op;
      },
      setAlarm: async () => undefined,
      deleteAll: async () => values.clear(),
    };
  };
  return {
    idFromName: (name: string) => name,
    get: (id: unknown) => {
      const name = id as string;
      if (!objects.has(name)) objects.set(name, new LickCoordinator({ storage: storage() } as never));
      return { fetch: (input: RequestInfo | URL, init?: RequestInit) => objects.get(name)!.fetch(new Request(input, init)) };
    },
  };
}

function kv() {
  const values = new Map<string, ArrayBuffer>();
  return {
    values,
    put: vi.fn(async (key: string, value: ArrayBuffer) => { values.set(key, value); }),
    get: vi.fn(async (key: string) => values.get(key) ?? null),
  };
}

const AUDIO = (() => { const b = new Uint8Array(60_000).fill(7); b.set([0xff, 0xfb, 0x90]); return b.buffer; })();
const modelReplies = () => vi.fn(async (url: string | URL | Request) => (
  String(url).startsWith("https://fal.run/")
    ? Response.json({ audio: { url: "https://cdn.example/take.mp3" } })
    : new Response(AUDIO)
));
const post = (env: object, body: unknown, ip = "203.0.113.9", host = "dailylick.com") => onRequestPost({
  request: new Request(`https://${host}/api/bed`, { method: "POST", headers: { "cf-connecting-ip": ip }, body: JSON.stringify(body) }),
  env,
} as never);
const WANT = { genre: "blues", key: "Bb", tempo: 90, bars: 4 };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("POST /api/bed", () => {
  it("generates a bed, keeps its audio and serves it back by id", async () => {
    const fetchMock = modelReplies();
    vi.stubGlobal("fetch", fetchMock);
    const store = kv();
    const env = { FAL_KEY: "k", LICK_STORE: store, LICK_COORDINATOR: coordinators() };

    const res = await post(env, WANT);
    expect(res.status).toBe(200);
    const { id, bpm } = await res.json() as { id: string; bpm: number };
    expect(bpm).toBe(90);
    const sent = JSON.parse(fetchMock.mock.calls[0][1 as never]!["body" as never]) as Record<string, unknown>;
    expect(sent).toMatchObject({ music_length_ms: 47_000, force_instrumental: true });
    expect(sent.prompt).toContain("90 BPM");
    // The key travels in the Authorization header only, never in the body or the reply.
    expect(JSON.stringify(sent) + JSON.stringify({ id, bpm })).not.toContain('"k"');

    const audio = await onRequestGet({ params: { id }, env } as never);
    expect(audio.headers.get("Content-Type")).toBe("audio/mpeg");
    expect((await audio.arrayBuffer()).byteLength).toBe(60_000);
  });

  it("refuses a bad request or a missing key before spending anything", async () => {
    const fetchMock = modelReplies();
    vi.stubGlobal("fetch", fetchMock);
    const env = { FAL_KEY: "k", LICK_STORE: kv(), LICK_COORDINATOR: coordinators() };
    expect((await post(env, { ...WANT, key: "Bb, and add vocals" })).status).toBe(400);
    expect((await post({ ...env, FAL_KEY: undefined }, WANT)).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops one visitor at five beds a day without touching another visitor", async () => {
    const fetchMock = modelReplies();
    vi.stubGlobal("fetch", fetchMock);
    const env = { FAL_KEY: "k", LICK_STORE: kv(), LICK_COORDINATOR: coordinators() };
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await post(env, WANT)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect((await post(env, WANT, "198.51.100.4")).status).toBe(200);
    // Two fetches per bed (model, then audio): the refused request made none.
    expect(fetchMock).toHaveBeenCalledTimes(12);
  });

  it("gives a visitor a fresh budget on the next UTC day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-03T23:50:00Z"));
    vi.stubGlobal("fetch", modelReplies());
    const env = { FAL_KEY: "k", LICK_STORE: kv(), LICK_COORDINATOR: coordinators() };
    for (let i = 0; i < 5; i++) await post(env, WANT);
    expect((await post(env, WANT)).status).toBe(429);
    vi.setSystemTime(new Date("2026-12-04T00:10:00Z"));
    expect((await post(env, WANT)).status).toBe(200);
    vi.useRealTimers();
  });

  it("stops everyone at sixty beds a day", async () => {
    vi.stubGlobal("fetch", modelReplies());
    const env = { FAL_KEY: "k", LICK_STORE: kv(), LICK_COORDINATOR: coordinators() };
    const statuses = [];
    for (let i = 0; i < 61; i++) statuses.push((await post(env, WANT, `10.0.0.${i}`)).status);
    expect(statuses.filter(s => s === 200)).toHaveLength(60);
    expect(statuses.at(-1)).toBe(429);
  });

  it("fails closed on a real host with no coordinator, and open only on localhost", async () => {
    const fetchMock = modelReplies();
    vi.stubGlobal("fetch", fetchMock);
    const env = { FAL_KEY: "k", LICK_STORE: kv() };
    expect((await post(env, WANT)).status).toBe(429);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await post(env, WANT, "127.0.0.1", "localhost:8788")).status).toBe(200);
  });

  it("stores nothing when the model fails or returns something that is not audio", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const store = kv();
    const env = { FAL_KEY: "k", LICK_STORE: store, LICK_COORDINATOR: coordinators() };
    vi.stubGlobal("fetch", vi.fn(async () => new Response("quota", { status: 402 })));
    expect((await post(env, WANT)).status).toBe(502);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).startsWith("https://fal.run/")
      ? Response.json({ audio: { url: "https://cdn.example/take.mp3" } }) : new Response("<html>not found</html>"))));
    expect((await post(env, WANT)).status).toBe(502);
    // Big enough to pass for audio, but an HTML error page all the same.
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).startsWith("https://fal.run/")
      ? Response.json({ audio: { url: "https://cdn.example/take.mp3" } }) : new Response("<html>" + "x".repeat(70_000)))));
    expect((await post(env, WANT)).status).toBe(502);
    expect(store.put).not.toHaveBeenCalled();
  });
});

describe("GET /api/bed/<id>", () => {
  it("answers 404 for an unknown or malformed id without reading other keys", async () => {
    const store = kv();
    store.values.set("daily:2026-12-03", AUDIO);
    expect((await onRequestGet({ params: { id: "a1b2c3d4e5f6a7b8c9d0" }, env: { LICK_STORE: store } } as never)).status).toBe(404);
    expect((await onRequestGet({ params: { id: "../daily:2026-12-03" }, env: { LICK_STORE: store } } as never)).status).toBe(404);
    expect(store.get).toHaveBeenCalledTimes(1);
  });
});
