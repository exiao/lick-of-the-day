// Jam rooms: the wire protocol and the pure room logic. The Cloudflare Durable
// Object (workers/daily-lick-cron/jam-room.ts), the local dev server
// (dev/jam-server.ts) and the browser client all share this file, so the room
// behaves the same in production and on localhost.
//
// A room syncs events and a clock, never audio: each browser plays its own
// instruments from the shared state below.
import { checkLick } from "./validate";
import { DURATION_BEATS } from "./durations";
import { cleanBed, type Bed } from "./bed";

export const JAM_COLORS = ["#e2553d", "#1f9d73", "#7a5be0", "#d98a12", "#0f8fb3", "#b3479c", "#5c7a1f", "#c2255c"];
export const MAX_PEERS = JAM_COLORS.length;
export const MAX_MESSAGE_BYTES = 48_000;
/** Play starts this far in the future so every client can start on the same beat. */
export const START_LEAD_MS = 400;
export const ROOM_ID = /^[a-z0-9]{4,16}$/;

export interface JamNote {
  pitch: string;
  duration: string;
  velocity?: number;
  articulation?: string;
}

export interface JamPeer {
  id: string;
  name: string;
  color: string;
}

/** Everything a late joiner needs to be where the room is. */
export interface JamShared {
  /** The room's lick (a validated Lick object), or null before anyone has set one. */
  lick: Record<string, unknown> | null;
  /** Sequencer edits to the lick's notes, or null when unedited. */
  notes: JamNote[] | null;
  tempo: number;
  swing: number;
  /** Groove style, or null for the lick's own default. */
  groove: string | null;
  /** The AI band's backing track, or null for the built-in drums, bass and comp. */
  bed: Bed | null;
  drums: boolean;
  bass: boolean;
  chords: boolean;
  playing: boolean;
  /** Server time (ms) at which beat 0 of the loop started; moves when the tempo changes. */
  startAt: number;
}

export type JamPatch = Partial<JamShared>;

export type ClientMessage =
  | { t: "hello"; name: string }
  | { t: "ping"; c: number }
  | { t: "name"; name: string }
  | { t: "note"; on: boolean; pitch: string; at: number }
  | { t: "cursor"; x: number; y: number; step: number | null }
  /**
   * `lick`: the lick this change was made against; the room drops the change if
   * it has moved on to another lick. `seed`: only fill a room that has no lick yet.
   */
  | { t: "set"; seq: number; patch: JamPatch; lick?: string; seed?: boolean };

export type ServerMessage =
  | { t: "welcome"; you: JamPeer; peers: JamPeer[]; state: JamShared; now: number }
  | { t: "full" }
  | { t: "pong"; c: number; now: number }
  | { t: "join"; peer: JamPeer }
  | { t: "leave"; id: string }
  | { t: "peer"; peer: JamPeer }
  | { t: "note"; from: string; on: boolean; pitch: string; at: number }
  | { t: "cursor"; from: string; x: number; y: number; step: number | null }
  | { t: "state"; from: string; seq: number; patch: JamPatch }
  /** The room refused a change (stale or malformed): here is what is true. */
  | { t: "sync"; state: JamShared };

export function emptyShared(): JamShared {
  return { lick: null, notes: null, tempo: 100, swing: 0, groove: null, bed: null, drums: true, bass: true, chords: true, playing: false, startAt: 0 };
}

export function cleanName(value: unknown): string {
  const name = typeof value === "string" ? value.replace(/[\p{Cc}<>]/gu, "").trim().slice(0, 20) : "";
  return name || "Guest";
}

/** Admit a peer with the first free colour, or null when the room is full. */
export function admitPeer(peers: JamPeer[], id: string, name: unknown): JamPeer | null {
  if (peers.length >= MAX_PEERS) return null;
  const color = JAM_COLORS.find(c => !peers.some(p => p.color === c)) ?? JAM_COLORS[0];
  return { id, name: cleanName(name), color };
}

const PITCH = /^([A-G][#b]?\d|rest)$/;
const ARTICULATIONS = ["normal", "staccato", "legato", "accent", "ghost"];
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function cleanNotes(value: unknown): JamNote[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > 512) return undefined;
  const notes: JamNote[] = [];
  for (const n of value) {
    if (!n || typeof n !== "object") return undefined;
    const { pitch, duration, velocity, articulation } = n as Record<string, unknown>;
    if (typeof pitch !== "string" || !PITCH.test(pitch)) return undefined;
    if (typeof duration !== "string" || !Object.hasOwn(DURATION_BEATS, duration)) return undefined;
    const note: JamNote = { pitch, duration };
    if (isNum(velocity)) note.velocity = Math.min(1, Math.max(0, velocity));
    if (typeof articulation === "string" && ARTICULATIONS.includes(articulation)) note.articulation = articulation;
    notes.push(note);
  }
  return notes;
}

function cleanLick(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const lick = value as Record<string, unknown>;
  if (typeof lick.id !== "string" || !lick.id.trim() || lick.id.length > 80) return undefined;
  if (!isNum(lick.bars) || !isNum(lick.tempo)) return undefined;
  // The same gate the lick API uses, so a room can never hold a lick the
  // notation or audio code would choke on.
  const issues = checkLick(lick, lick.bars);
  if (issues.fatal.length > 0 || issues.strict.length > 0) return undefined;
  return lick;
}

/** Keep only well-formed fields of a client patch. */
export function cleanPatch(raw: unknown): JamPatch {
  const patch: JamPatch = {};
  if (!raw || typeof raw !== "object") return patch;
  const p = raw as Record<string, unknown>;
  if ("lick" in p) {
    const lick = cleanLick(p.lick);
    if (lick) patch.lick = lick;
  }
  if ("notes" in p) {
    const notes = cleanNotes(p.notes);
    if (notes !== undefined) patch.notes = notes;
  }
  if (isNum(p.tempo) && p.tempo >= 40 && p.tempo <= 240) patch.tempo = Math.round(p.tempo);
  if (isNum(p.swing) && p.swing >= 0 && p.swing <= 1) patch.swing = p.swing;
  if (p.groove === null || (typeof p.groove === "string" && /^[a-z]{1,16}$/.test(p.groove))) patch.groove = p.groove;
  if ("bed" in p) {
    const bed = cleanBed(p.bed);
    if (bed !== undefined) patch.bed = bed;
  }
  for (const key of ["drums", "bass", "chords", "playing"] as const) {
    if (typeof p[key] === "boolean") patch[key] = p[key];
  }
  return patch;
}

/** Apply a cleaned patch. Returns the next state and the patch to broadcast (with derived fields). */
export function applyPatch(state: JamShared, patch: JamPatch, now: number): { state: JamShared; patch: JamPatch } {
  const out: JamPatch = { ...patch };
  if (patch.lick) {
    // A new lick starts from its own tempo and feel, stopped and unedited,
    // unless the same patch says otherwise (a client re-seeding a room).
    const lick = patch.lick;
    out.notes = patch.notes ?? null;
    out.tempo = patch.tempo ?? Math.round(lick.tempo as number);
    out.swing = patch.swing ?? (isNum(lick.swing) ? Math.min(1, Math.max(0, lick.swing)) : 0);
    out.groove = patch.groove ?? null;
    out.bed = patch.bed ?? null;
    out.playing = false;
  }
  // The band plays at one tempo: calling it sets the room's tempo, and a
  // different tempo afterwards sends it home.
  if (out.bed) out.tempo = out.bed.bpm;
  else if (out.tempo !== undefined && state.bed && out.bed === undefined && out.tempo !== state.bed.bpm) out.bed = null;
  const next: JamShared = { ...state, ...out };
  if (next.playing && !state.playing) {
    next.startAt = out.startAt = now + START_LEAD_MS;
  } else if (next.playing && next.tempo !== state.tempo && now > state.startAt) {
    // Keep the musical position: move the anchor so the beat count is unchanged.
    const beats = ((now - state.startAt) / 60000) * state.tempo;
    next.startAt = out.startAt = now - (beats * 60000) / next.tempo;
  } else {
    delete out.startAt;
    next.startAt = state.startAt;
  }
  return { state: next, patch: out };
}

export interface Outcome {
  state?: JamShared;
  peer?: JamPeer;
  toSender?: ServerMessage;
  toOthers?: ServerMessage;
  toAll?: ServerMessage;
}

/** Handle one message from an admitted peer. Pure: the host does the sending and storing. */
export function handleMessage(state: JamShared, peer: JamPeer, raw: string, now: number): Outcome {
  if (raw.length > MAX_MESSAGE_BYTES) return {};
  let msg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    msg = parsed as Record<string, unknown>;
  } catch {
    return {};
  }
  switch (msg.t) {
    case "ping":
      return isNum(msg.c) ? { toSender: { t: "pong", c: msg.c, now } } : {};
    case "name": {
      const next = { ...peer, name: cleanName(msg.name) };
      return { peer: next, toAll: { t: "peer", peer: next } };
    }
    case "note":
      if (typeof msg.pitch !== "string" || !PITCH.test(msg.pitch) || msg.pitch === "rest" || typeof msg.on !== "boolean") return {};
      return { toOthers: { t: "note", from: peer.id, on: msg.on, pitch: msg.pitch, at: isNum(msg.at) ? msg.at : now } };
    case "cursor": {
      if (!isNum(msg.x) || !isNum(msg.y)) return {};
      const step = isNum(msg.step) && msg.step >= 0 && msg.step < 1024 ? Math.floor(msg.step) : null;
      return { toOthers: { t: "cursor", from: peer.id, x: msg.x, y: msg.y, step } };
    }
    case "set": {
      const patch = cleanPatch(msg.patch);
      // A change made against a lick the room has since left (an edit racing a
      // lick switch) or a seed for a room someone else already filled is stale.
      const stale = msg.seed === true
        ? state.lick !== null
        : !patch.lick && typeof msg.lick === "string" && msg.lick !== state.lick?.id;
      if (stale || Object.keys(patch).length === 0) return { toSender: { t: "sync", state } };
      const applied = applyPatch(state, patch, now);
      return { state: applied.state, toAll: { t: "state", from: peer.id, seq: isNum(msg.seq) ? msg.seq : 0, patch: applied.patch } };
    }
    default:
      return {};
  }
}

/** Beats elapsed since the loop anchor at server time `now` (negative before the start). */
export function beatsSince(startAt: number, tempo: number, now: number): number {
  return ((now - startAt) / 60000) * tempo;
}
