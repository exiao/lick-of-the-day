import { describe, expect, it } from "vitest";
import {
  admitPeer, applyPatch, beatsSince, cleanPatch, emptyShared, handleMessage,
  JAM_COLORS, MAX_MESSAGE_BYTES, MAX_PEERS, START_LEAD_MS, type JamPeer, type JamShared,
} from "./jam";
import { SOUL_LICKS } from "../../src/utils/soul-licks";
import { CURATED_LICKS } from "../../src/utils/curated-licks";

const lick = { ...SOUL_LICKS[0].lick } as unknown as Record<string, unknown>;
const peer: JamPeer = { id: "p1", name: "Nina", color: JAM_COLORS[0] };
const send = (state: JamShared, message: unknown, now = 1000) => handleMessage(state, peer, JSON.stringify(message), now);

describe("jam room admission", () => {
  it("gives each player a distinct colour and refuses the ninth", () => {
    const peers: JamPeer[] = [];
    for (let i = 0; i < MAX_PEERS; i++) peers.push(admitPeer(peers, `p${i}`, `Player ${i}`)!);
    expect(new Set(peers.map(p => p.color)).size).toBe(MAX_PEERS);
    expect(admitPeer(peers, "late", "Late")).toBeNull();
  });

  it("reuses the colour of a player who left and cleans names", () => {
    const a = admitPeer([], "a", "  <b>Miles</b>\u0007 ")!;
    const b = admitPeer([a], "b", 42)!;
    expect(a.name).toBe("bMiles/b");
    expect(b.name).toBe("Guest");
    expect(admitPeer([b], "c", "x".repeat(50))).toMatchObject({ color: a.color, name: "x".repeat(20) });
  });
});

describe("jam room state", () => {
  it("accepts every lick the app ships, so any of them can be the room's lick", () => {
    for (const { lick: shipped } of [...SOUL_LICKS, ...CURATED_LICKS]) {
      expect(cleanPatch({ lick: shipped }).lick, shipped.id).toBeDefined();
    }
  });

  it("drops malformed fields instead of storing them", () => {
    expect(cleanPatch({
      lick: { id: "x", title: "no notes" }, notes: [{ pitch: "H9", duration: "8n" }], tempo: 241, swing: 2,
      groove: "<script>", drums: "yes", startAt: 5,
    })).toEqual({});
    expect(cleanPatch({ notes: [{ pitch: "Eb4", duration: "8n", velocity: 3, articulation: "loud", extra: 1 }], tempo: 97.6 }))
      .toEqual({ notes: [{ pitch: "Eb4", duration: "8n", velocity: 1 }], tempo: 98 });
    // A duration or articulation the audio code has no entry for would throw mid-playback.
    expect(cleanPatch({ notes: [{ pitch: "C4", duration: "3n" }] })).toEqual({});
    expect(cleanPatch({ notes: [{ pitch: "C4", duration: "4n", articulation: "ghost" }] }).notes?.[0].articulation).toBe("ghost");
  });

  it("a new lick resets edits, tempo and transport for everyone", () => {
    const before: JamShared = { ...emptyShared(), notes: [{ pitch: "C4", duration: "4n" }], tempo: 60, groove: "swing", playing: true, startAt: 1 };
    const { state, patch } = applyPatch(before, { lick }, 5000);
    expect(state).toMatchObject({ lick, notes: null, tempo: lick.tempo, groove: null, playing: false });
    expect(patch).toMatchObject({ notes: null, tempo: lick.tempo, playing: false });
  });

  it("play picks one shared downbeat slightly ahead; a second play does not restart it", () => {
    const first = send(emptyShared(), { t: "set", seq: 1, patch: { playing: true } }, 1000);
    expect(first.state).toMatchObject({ playing: true, startAt: 1000 + START_LEAD_MS });
    expect(first.toAll).toMatchObject({ t: "state", from: "p1", seq: 1, patch: { playing: true, startAt: 1000 + START_LEAD_MS } });
    const second = send(first.state!, { t: "set", seq: 2, patch: { playing: true } }, 3000);
    expect(second.state!.startAt).toBe(1000 + START_LEAD_MS);
    expect(second.toAll).toMatchObject({ patch: { playing: true } });
    expect((second.toAll as { patch: object }).patch).not.toHaveProperty("startAt");
  });

  it("a tempo change while playing keeps the beat position", () => {
    const playing: JamShared = { ...emptyShared(), tempo: 120, playing: true, startAt: 0 };
    const now = 10_000; // 20 beats in at 120 bpm
    const { state, patch } = applyPatch(playing, { tempo: 90 }, now);
    expect(beatsSince(state.startAt, state.tempo, now)).toBeCloseTo(20, 9);
    expect(patch.startAt).toBe(state.startAt);
    // Stopped rooms and unchanged tempos leave the anchor alone.
    expect(applyPatch({ ...playing, playing: false }, { tempo: 90 }, now).patch).not.toHaveProperty("startAt");
    expect(applyPatch(playing, { swing: 0.4 }, now).state.startAt).toBe(0);
  });
});

describe("jam room messages", () => {
  it("relays notes and cursors to the other players only", () => {
    expect(send(emptyShared(), { t: "note", on: true, pitch: "Bb4", at: 990 }))
      .toEqual({ toOthers: { t: "note", from: "p1", on: true, pitch: "Bb4", at: 990 } });
    expect(send(emptyShared(), { t: "cursor", x: 0.25, y: 0.5, step: 7.9 }))
      .toEqual({ toOthers: { t: "cursor", from: "p1", x: 0.25, y: 0.5, step: 7 } });
  });

  it("answers pings with the room clock and renames for everyone", () => {
    expect(send(emptyShared(), { t: "ping", c: 12.5 }, 777)).toEqual({ toSender: { t: "pong", c: 12.5, now: 777 } });
    const renamed = send(emptyShared(), { t: "name", name: "Ella" });
    expect(renamed.peer).toEqual({ ...peer, name: "Ella" });
    expect(renamed.toAll).toEqual({ t: "peer", peer: { ...peer, name: "Ella" } });
  });

  it("refuses an edit made against a lick the room has left, and tells the sender what is true", () => {
    const other = { ...SOUL_LICKS[1].lick } as unknown as Record<string, unknown>;
    const state: JamShared = { ...emptyShared(), lick: other };
    const notes = [{ pitch: "C4", duration: "4n" }];
    // Nina edited `lick`, but someone switched the room to `other` first.
    expect(send(state, { t: "set", seq: 4, lick: lick.id, patch: { notes } })).toEqual({ toSender: { t: "sync", state } });
    expect(send(state, { t: "set", seq: 5, lick: other.id, patch: { notes } }).state?.notes).toEqual(notes);
    // Switching the lick itself is never stale.
    expect(send(state, { t: "set", seq: 6, lick: "anything", patch: { lick } }).state?.lick).toEqual(lick);
  });

  it("a seed only fills an empty room", () => {
    const seeded = send(emptyShared(), { t: "set", seq: 1, seed: true, patch: { lick, tempo: 70 } });
    expect(seeded.state).toMatchObject({ lick, tempo: 70 });
    const late = send(seeded.state!, { t: "set", seq: 1, seed: true, patch: { lick: SOUL_LICKS[1].lick, tempo: 200 } });
    expect(late).toEqual({ toSender: { t: "sync", state: seeded.state } });
  });

  it("answers a change it cannot use with the current state", () => {
    const state = emptyShared();
    expect(send(state, { t: "set", seq: 1, patch: { tempo: "fast" } })).toEqual({ toSender: { t: "sync", state } });
  });

  it("ignores junk, unknown types, bad notes and oversized messages", () => {
    const state = emptyShared();
    expect(handleMessage(state, peer, "not json", 0)).toEqual({});
    expect(handleMessage(state, peer, "null", 0)).toEqual({});
    expect(send(state, { t: "admin" })).toEqual({});
    expect(send(state, { t: "note", on: true, pitch: "rest" })).toEqual({});
    expect(handleMessage(state, peer, JSON.stringify({ t: "name", name: "x".repeat(MAX_MESSAGE_BYTES) }), 0)).toEqual({});
  });
});
