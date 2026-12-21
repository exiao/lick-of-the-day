// How a written line is performed: where each note sits against the beat
// (microtiming), how loud it is, how long it sounds and how it is released.
//
// Pure and deterministic: the same lick and pass of the loop get the same
// performance in every browser of a jam room, and each pass is played a little
// differently from the last. Times are in beats so they follow the live tempo.
//
// The timing rules follow measured jazz practice (Friberg & Sundström 2002):
// a soloist's on-beat notes sit behind the drummer's while the off-beats line
// up with the ride, so the line swings a little less than the rhythm section.
import type { Articulation, Genre, Note } from "../types/lick";
import { durationToBeats, noteOnsets } from "../utils/music";

export interface PlayedNote {
  /** How far behind the written (already swung) position the note lands, in beats. */
  lagBeats: number;
  velocity: number;
  /** How long the key is held, in beats. */
  soundBeats: number;
  /** Fade-in and fade-out of the sample, in seconds. */
  attack: number;
  release: number;
}

interface Feel {
  /** Lag of a note on the strong part of the swing grid, and on its off-beat, in beats. */
  onLag: number;
  offLag: number;
  /** Held fraction of the slot for a plain note that leads into another note. */
  connect: number;
  /** Lift on off-beats that lead into the beat (the bebop "doo-BAH" accent). */
  upbeatAccent: number;
  /** A short last note of a phrase is clipped to this fraction of its slot. */
  phraseEnd: number;
}

const FEEL: Record<Genre, Feel> = {
  jazz:  { onLag: 0.035, offLag: 0.008, connect: 0.98, upbeatAccent: 0.07, phraseEnd: 0.6 },
  blues: { onLag: 0.04,  offLag: 0.012, connect: 0.9,  upbeatAccent: 0.05, phraseEnd: 0.65 },
  rnb:   { onLag: 0.042, offLag: 0.028, connect: 0.94, upbeatAccent: 0.03, phraseEnd: 0.7 },
  funk:  { onLag: 0.004, offLag: 0.004, connect: 0.55, upbeatAccent: 0.05, phraseEnd: 0.5 },
  bossa: { onLag: 0.012, offLag: 0.01,  connect: 0.92, upbeatAccent: 0,    phraseEnd: 0.8 },
};

const BASE_VELOCITY: Record<Articulation, number> = { normal: 0.7, staccato: 0.75, legato: 0.65, accent: 0.95, ghost: 0.3 };

/** A repeatable number in [-1, 1) for a note index: the same "human" wobble every time. */
export function wobble(index: number, salt: number): number {
  const x = Math.sin((index + 1) * 12.9898 + salt * 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

const isRest = (n: Note | undefined) => !n || n.pitch === "rest";

function midi(pitch: string): number {
  const m = /^([A-G])([#b]?)(\d)$/.exec(pitch);
  if (!m) return 60;
  const pc = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1] as "C"]! + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0);
  return (Number(m[3]) + 1) * 12 + pc;
}

/** How far a phrase swells towards its highest note (velocity, linear gain). */
const ARC = 0.16;
/** Dynamics are spread this much wider around the middle than the written levels. */
const SPREAD = 1.6;
const MIDDLE = 0.62;

/** For each note, its place in its phrase (a run of notes between rests): 1 at the peak, 0 at the far end. */
function phraseShape(notes: Note[]): { arc: number; phrase: number }[] {
  const out = notes.map(() => ({ arc: 0, phrase: 0 }));
  let phrase = 0;
  for (let i = 0; i < notes.length;) {
    if (isRest(notes[i])) { i++; continue; }
    let end = i;
    while (end + 1 < notes.length && !isRest(notes[end + 1])) end++;
    let peak = i;
    for (let j = i; j <= end; j++) if (midi(notes[j].pitch) > midi(notes[peak].pitch)) peak = j;
    for (let j = i; j <= end; j++) {
      const reach = j <= peak ? peak - i : end - peak;
      out[j] = { arc: reach === 0 ? 1 : 1 - Math.abs(j - peak) / reach, phrase };
    }
    phrase++;
    i = end + 1;
  }
  return out;
}

/**
 * Perform a line. Returns one entry per note (null for rests). `grid` is the
 * subdivision the groove swings on: 8ths for swing and backbeat, 16ths for a
 * neo-soul pocket. `pass` is which time round the loop this is: each pass
 * leans on its phrases a little differently, as a player does.
 */
export function performLine(notes: Note[], genre: Genre, grid: "8n" | "16n" = "8n", pass = 0): (PlayedNote | null)[] {
  const feel = FEEL[genre] ?? FEEL.jazz;
  const onsets = noteOnsets(notes);
  const shape = phraseShape(notes);
  const salt = (pass % 997) * 7;
  const pair = grid === "16n" ? 0.5 : 1; // beats in one strong + weak pair
  const played = notes.map((note, i): PlayedNote | null => {
    if (isRest(note)) return null;
    const articulation = note.articulation ?? "normal";
    const slot = durationToBeats(note.duration);
    const prev = notes[i - 1];
    const next = notes[i + 1];
    const pos = (((onsets[i] % pair) + pair) % pair) / pair; // 0 = strong, 0.5 = the off-beat
    const offBeat = Math.abs(pos - 0.5) < 0.01;
    const onBeat = pos < 0.01;
    const leadsOn = !isRest(next);
    const here = midi(note.pitch);

    // --- Timing: behind the beat on the strong notes, closer to the drums off the beat.
    let lagBeats = offBeat ? feel.offLag : onBeat ? feel.onLag : (feel.onLag + feel.offLag) / 2;
    if (articulation === "accent") lagBeats *= 0.6; // an accent speaks on time
    // The first and last notes, notes after the off-beat (which heavy swing already pushes towards
    // the next beat) and the notes they lead into keep one small fixed wobble, so their order is
    // timed as it always was.
    const after = (k: number) => k >= 0 && ((((onsets[k] % pair) + pair) % pair) / pair) > 0.5 + 1e-6;
    const steady = i === 0 || i === notes.length - 1 || after(i) || after(i - 1);
    // A human few milliseconds either way (in proportion to how far the style lays back), never
    // more than a quarter of the note's own length: a short note stays where it was written.
    lagBeats = Math.min(slot * 0.25, Math.max(0, lagBeats + (steady ? wobble(i, 1) * 0.006 : wobble(i, 1 + salt) * feel.onLag * 0.3)));

    // --- Dynamics: the written velocity, shaped by the line.
    let velocity = note.velocity ?? BASE_VELOCITY[articulation];
    if (articulation !== "ghost") {
      const before = isRest(prev) ? null : midi(prev!.pitch);
      const after = isRest(next) ? null : midi(next!.pitch);
      if (before !== null && after !== null && here > before && here > after) velocity += 0.06; // top of the shape
      if (before !== null && after !== null && here < before && here < after) velocity -= 0.03;
      if (offBeat && leadsOn && slot <= pair / 2 + 1e-6) velocity += feel.upbeatAccent;
      if (onBeat && leadsOn && !isRest(prev) && slot <= pair / 2 + 1e-6 && articulation === "normal") velocity -= 0.04;
      if (isRest(prev)) velocity += 0.03; // the first note of a phrase speaks
      // Swell into the phrase's top note and fall away after it; each pass leans on a phrase a bit more or less.
      velocity += ARC * (shape[i].arc - 0.5) + wobble(shape[i].phrase, 3 + salt) * 0.08;
      velocity = MIDDLE + (velocity - MIDDLE) * SPREAD;
      velocity = Math.min(1, Math.max(0.15, velocity + wobble(i, 2 + salt) * 0.05));
    } else {
      velocity = Math.min(0.42, Math.max(0.12, velocity + wobble(i, 2 + salt) * 0.025));
    }

    // --- Length and release.
    let held: number;
    let release: number;
    let attack = 0;
    if (articulation === "staccato") {
      held = Math.min(slot * 0.45, 0.3);
      release = 0.08;
    } else if (articulation === "ghost") {
      held = slot * 0.6;
      release = 0.1;
      attack = 0.012;
    } else if (leadsOn) {
      // Inside a phrase: legato notes overlap the next one, plain notes just reach it.
      held = articulation === "legato" ? slot + 0.04 : slot * (articulation === "accent" ? Math.min(1, feel.connect + 0.04) : feel.connect);
      // The key comes up as the next one goes down: the tail overlaps it a little, as legato fingers do.
      release = articulation === "legato" ? 0.26 : feel.connect >= 0.9 ? 0.2 : 0.14;
      if (articulation === "legato") attack = 0.006;
    } else if (slot <= 0.5) {
      // A short note that ends a phrase is cut off, not left to ring.
      held = slot * (articulation === "legato" ? 0.9 : feel.phraseEnd);
      release = 0.18;
    } else {
      // A long last note is held to the end of its slot and let go gently.
      held = slot * 0.96;
      release = Math.min(0.9, 0.3 + slot * 0.15);
    }
    return { lagBeats, velocity, soundBeats: held, attack, release };
  });
  // Swing delays a note more the later it sits in its pair, up to the off-beat's
  // own delay, so a note written after the off-beat can end up a few
  // milliseconds before the next one. Such a note never lags more than the note
  // it leads into (round the loop too), or the lag would put it after that note.
  // Twice, so the last note sees the first note's final lag.
  for (let pass = 0; pass < 2; pass++) {
    for (let i = played.length - 1; i >= 0; i--) {
      const here = played[i];
      const next = played[(i + 1) % played.length];
      const pos = (((onsets[i] % pair) + pair) % pair) / pair;
      if (here && next && played.length > 1 && pos > 0.5 + 1e-6) here.lagBeats = Math.min(here.lagBeats, next.lagBeats);
    }
  }
  return played;
}
