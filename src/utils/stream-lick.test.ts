import { afterEach, expect, it, vi } from "vitest";
import { SSE_HEADERS, sseData, sseDone, sseError } from "../../functions/_shared/sse";
import { SOUL_LICKS } from "./soul-licks";
import { streamLick } from "./stream-lick";

afterEach(() => vi.unstubAllGlobals());

const lick = SOUL_LICKS[1].lick;

function generate(payload: unknown, terminal: string) {
  const body = sseData(JSON.stringify(payload)) + terminal;
  vi.stubGlobal("fetch", async () => new Response(body, { headers: SSE_HEADERS }));
  return streamLick("rnb", 4);
}

it("uses the server's completion id even when the model supplies its own", async () => {
  await expect(generate(lick, sseDone("canonical"))).resolves.toEqual({ ...lick, id: "canonical" });
});

it("rejects a complete-looking lick if the server reports failure or disconnects", async () => {
  await expect(generate(lick, sseError("generation failed"))).rejects.toThrow("generation failed");
  await expect(generate(lick, "")).rejects.toThrow("Stream ended before completion");
});

it("rejects an out-of-bounds chord even after a success frame", async () => {
  const chords = [...lick.chords, { chord: "F7", bar: 5, beat: 1 }];
  await expect(generate({ ...lick, chords }, sseDone("bad"))).rejects.toMatchObject({ kind: "api" });
});
