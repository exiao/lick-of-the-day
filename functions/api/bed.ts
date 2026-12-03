import { bedPrompt, bedSeconds, cleanBedRequest } from "../_shared/bed";
import type { CoordinatorNamespace } from "../_shared/coordinator";

interface Env {
  FAL_KEY?: string;
  LICK_STORE: KVNamespace;
  LICK_COORDINATOR?: CoordinatorNamespace;
}

const MODEL_URL = "https://fal.run/elevenlabs/music/v2.5";
// Each bed costs real money, so both limits are low. Fixed UTC-day windows.
const PER_VISITOR_PER_DAY = 5;
const EVERYONE_PER_DAY = 60;
const KEEP_SECONDS = 24 * 60 * 60;
const MAX_BYTES = 8_000_000;

// Admit one more request under `name`, or refuse. Fails closed: without the
// coordinator there is nothing to stop a loop of paid generations.
async function admit(coordinator: CoordinatorNamespace | undefined, name: string, max: number): Promise<boolean> {
  if (!coordinator) return false;
  try {
    const stub = coordinator.get(coordinator.idFromName(name));
    return (await stub.fetch(`https://lick-coordinator/rate-limit/admit?max=${max}&hours=24`, { method: "POST" })).status === 204;
  } catch (err) {
    console.error("Bed rate limit check failed:", err);
    return false;
  }
}

// Generate a band bed for a lick and keep the audio for a day at /api/bed/<id>.
export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid or missing JSON body" }, { status: 400 });
  }
  const wanted = cleanBedRequest(body);
  if (!wanted) return Response.json({ error: "Invalid genre, key, tempo, bars or chords" }, { status: 400 });
  if (!env.FAL_KEY) return Response.json({ error: "The band is not set up here" }, { status: 503 });

  const day = new Date().toISOString().slice(0, 10);
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  // `wrangler pages dev` has no coordinator; the developer's own key is the only one at risk there.
  const local = ["localhost", "127.0.0.1"].includes(new URL(request.url).hostname);
  if (!local && (!(await admit(env.LICK_COORDINATOR, `bed:${ip}:${day}`, PER_VISITOR_PER_DAY))
    || !(await admit(env.LICK_COORDINATOR, `bed:all:${day}`, EVERYONE_PER_DAY)))) {
    return Response.json({ error: "The band is booked up for today. Try again tomorrow." }, { status: 429 });
  }

  try {
    const res = await fetch(MODEL_URL, {
      method: "POST",
      signal: AbortSignal.timeout(90_000),
      headers: { "Content-Type": "application/json", Authorization: `Key ${env.FAL_KEY}` },
      body: JSON.stringify({
        prompt: bedPrompt(wanted),
        music_length_ms: bedSeconds(wanted) * 1000,
        force_instrumental: true,
        output_format: "mp3_44100_128",
      }),
    });
    if (!res.ok) throw new Error(`music model answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const url = ((await res.json()) as { audio?: { url?: unknown } }).audio?.url;
    if (typeof url !== "string" || !url.startsWith("https://")) throw new Error("music model returned no audio");
    const audio = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!audio.ok) throw new Error(`audio download answered ${audio.status}`);
    if (Number(audio.headers.get("Content-Length") ?? 0) > MAX_BYTES) throw new Error("audio is too large");
    const bytes = await audio.arrayBuffer();
    if (bytes.byteLength < 50_000 || bytes.byteLength > MAX_BYTES) throw new Error(`unexpected audio size ${bytes.byteLength}`);
    // An MP3 starts with an ID3 tag or a frame sync; anything else would only fail in the browser.
    const head = new Uint8Array(bytes, 0, 3);
    const mp3 = (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
    if (!mp3) throw new Error("music model returned something that is not MP3 audio");

    // The first letter says what was made (see bedKind): only this endpoint can mint a drums id.
    const hex = crypto.randomUUID().replace(/-/g, "");
    const id = wanted.kind === "drums" ? `k${hex.slice(0, 19)}` : hex.slice(0, 20);
    await env.LICK_STORE.put(`bed:${id}`, bytes, { expirationTtl: KEEP_SECONDS });
    return Response.json({ id, bpm: wanted.tempo, kind: wanted.kind });
  } catch (err) {
    console.error("Bed generation failed:", err);
    return Response.json({ error: "The band could not make it. Try again." }, { status: 502 });
  }
};
