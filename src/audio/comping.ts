// The comping hand: rootless jazz voicings that move by the smallest step from
// one chord to the next, played in a rhythm that fits the groove and pushes
// into each new chord.
//
// Pure data on the same 16th-note step grid as groove.ts, so the transport's
// swing moves the comp exactly as it moves the drums and bass.
import type { Chord } from "../types/lick";
import { chordRootPc, chordToneIntervals } from "../utils/chords";
import type { GrooveStyle } from "./groove";

export interface CompHit {
  step: number;
  lengthSteps: number;
  pitches: string[];
  velocity: number;
  /** The push at the end of the form into the chord at its top. */
  seamPush?: boolean;
  /** The chord at the top of the form that `seamPush` plays early: not struck again while that push is ringing. */
  tied?: boolean;
  /** A hit that only fills (no chord change, no push): a pass may leave it out. */
  optional?: boolean;
}

const FLAT_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
const name = (midi: number) => `${FLAT_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;

/** The lowest voice sits in this octave (C3 to B3), which keeps the hand under the lick. */
const LOW = 48;
const CENTRE = 57;
const TOP = 65;

/**
 * Rootless left-hand shapes (semitones above the root), in the two inversions
 * pianists call A and B. The bass has the root; the hand has the 3rd and 7th
 * plus the colour tones that belong to the chord.
 */
function shapes(symbol: string): number[][] {
  // "Fdom7" is F7; a slash bass is the bass player's business.
  const chord = symbol.replace(/\/.*$/, "").replace(/^([A-G][b#]?)dom/, "$1");
  const q = chord.replace(/^[A-G][b#]?/, "");
  const tones = chordToneIntervals(chord);
  if (/^(m7b5|ø|-7b5|min7b5)/.test(q)) return [[3, 6, 10, 12], [10, 12, 15, 18]];
  if (/^(dim7|o7)/.test(q)) return [[3, 6, 9, 12], [9, 12, 15, 18]];
  if (/^(dim|o)/.test(q)) return [[3, 6, 12], [6, 12, 15]]; // a diminished triad stays a triad
  if (/^(maj|M|Δ)/.test(q)) {
    return tones.length > 3 ? [[4, 7, 11, 14], [11, 14, 16, 19]] : [[4, 7, 9, 14], [9, 14, 16, 19]];
  }
  if (/^(m6|min6|-6)/.test(q)) return [[3, 7, 9, 14], [9, 14, 15, 19]];
  if (/^(m|min|-)/.test(q)) return [[3, 7, 10, 14], [10, 14, 15, 19]];
  if (/^(aug|\+)/.test(q)) return [[4, 8, 12], [8, 12, 16]];
  if (/^sus2/.test(q)) return [[2, 7, 12], [7, 12, 14]];
  if (/sus/.test(q)) return [[5, 7, 10, 14], [10, 14, 17, 19]];
  if (/^(7|9|11|13)/.test(q)) {
    if (/alt|#9/.test(q)) return [[4, 8, 10, 15], [10, 15, 16, 20]];   // 3 #5 b7 #9
    if (/b9/.test(q)) return [[4, 8, 10, 13], [10, 13, 16, 20]];        // 3 b13 b7 b9
    if (/#11|b5/.test(q)) return [[4, 6, 10, 14], [10, 14, 16, 18]];    // 3 #11 b7 9
    if (/#5|b13|\+/.test(q)) return [[4, 8, 10, 14], [10, 14, 16, 20]]; // 3 b13 b7 9
    return [[4, 9, 10, 14], [10, 14, 16, 21]];                          // 3 13 b7 9
  }
  if (/^6/.test(q) || q === "") return [[4, 7, 9, 14], [9, 14, 16, 19]]; // 3 5 6 9
  return [tones.slice(1), [...tones.slice(2), 12 + tones[1]]];
}

/** Each shape placed so its lowest voice is in the LOW octave. */
function placements(chord: string, root: number): number[][] {
  return shapes(chord).map((shape) => {
    let base = LOW + root;
    while (base + shape[0] >= LOW + 12) base -= 12;
    while (base + shape[0] < LOW) base += 12;
    return shape.map(iv => base + iv);
  });
}

/** How far the hand moves between two voicings: voice by voice, top voice counted twice. */
function movement(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[a.length - 1 - i] - b[b.length - 1 - i]);
  return sum + Math.abs(a[a.length - 1] - b[b.length - 1]);
}

/**
 * A voicing (MIDI notes, low to high) for each chord, each chosen to move as
 * little as possible from the one before. A chord with no root gets null.
 */
export function voiceLead(chords: string[]): (number[] | null)[] {
  let prev: number[] | null = null;
  return chords.map((chord) => {
    const root = chordRootPc(chord);
    if (root === null) return null;
    const all = placements(chord, root);
    // Under the lick when any shape fits there; the smallest move among those.
    const under = all.filter(v => v[v.length - 1] <= TOP);
    const options = under.length > 0 ? under : all;
    const from = prev;
    // A top voice above F4 starts to sit in the lick's register: allowed, but only when nothing else is close.
    const cost = (v: number[]) => (from ? movement(from, v) : Math.abs(v.reduce((s, m) => s + m, 0) / v.length - CENTRE))
      + 3 * Math.max(0, v[v.length - 1] - TOP);
    prev = options.reduce((best, v) => (cost(v) < cost(best) ? v : best));
    return prev;
  });
}

interface Slot { pos: number; len: number; vel: number; push?: boolean }

// Bar A is odd bars, bar B even bars. A `push` plays the chord of the next bar
// an eighth early and holds it over the bar line.
const RHYTHMS: Record<GrooveStyle, { a: Slot[]; b: Slot[] }> = {
  // The Charleston, then its answer with a push into the next bar.
  swing: {
    a: [{ pos: 0, len: 2, vel: 0.34 }, { pos: 6, len: 5, vel: 0.4 }],
    b: [{ pos: 6, len: 3, vel: 0.34 }, { pos: 14, len: 6, vel: 0.42, push: true }],
  },
  backbeat: {
    a: [{ pos: 0, len: 6, vel: 0.36 }, { pos: 10, len: 4, vel: 0.32 }],
    b: [{ pos: 0, len: 6, vel: 0.36 }, { pos: 10, len: 3, vel: 0.3 }, { pos: 14, len: 6, vel: 0.38, push: true }],
  },
  // Electric-piano pocket: a held chord, a 16th answer, a push on the "and" of 4.
  pocket: {
    a: [{ pos: 0, len: 6, vel: 0.36 }, { pos: 7, len: 3, vel: 0.28 }],
    b: [{ pos: 0, len: 5, vel: 0.36 }, { pos: 7, len: 2, vel: 0.28 }, { pos: 14, len: 6, vel: 0.38, push: true }],
  },
};

/** Melody notes starting within this window round a comp hit make the line "busy" there. */
const BUSY_BEFORE = 2;
const BUSY_AFTER = 6;
const BUSY_NOTES = 4;

/**
 * The comp for a form. `lineSteps` are the steps the lick's notes start on: where
 * the line is running, the hand plays only the chord changes and the pushes and
 * leaves the rest of the space to the soloist.
 */
export function buildComp(style: GrooveStyle, chords: Chord[], bars: number, beatsPerBar: number, lineSteps: number[] = []): CompHit[] {
  const stepsPerBar = beatsPerBar * 4;
  const total = bars * stepsPerBar;
  if (total <= 0) return [];
  const byStep = new Map<number, string>();
  for (const c of chords) {
    const step = Math.round(((c.bar - 1) * beatsPerBar + (c.beat - 1)) * 4);
    if (Number.isFinite(step) && step >= 0 && step < total) byStep.set(step, c.chord);
  }
  const changes = [...byStep].sort((x, y) => x[0] - y[0]).map(([step, chord]) => ({ step, chord }));
  if (changes.length === 0) return [];
  const voicings = voiceLead(changes.map(c => c.chord));
  /** Index of the chord sounding at a step (the last one wraps round before the first). */
  const at = (step: number) => {
    let found = changes.length - 1;
    changes.forEach((c, i) => { if (c.step <= step) found = i; });
    return found;
  };
  const nextChange = (step: number) => changes.find(c => c.step > step)?.step ?? total + changes[0].step;

  const hits: CompHit[] = [];
  const add = (step: number, len: number, vel: number, index: number) => {
    const voicing = voicings[index];
    if (voicing) hits.push({ step, lengthSteps: Math.max(1, len), pitches: voicing.map(name), velocity: vel });
  };
  /** Steps from a bar line to the first chord change inside that bar (or a whole bar). */
  const clearAfter = (barLine: number) => (changes.find(c => c.step > barLine && c.step < barLine + stepsPerBar)?.step ?? barLine + stepsPerBar) - barLine;
  const rhythm = RHYTHMS[style];
  const busy = (step: number) => lineSteps.filter(s => {
    const d = (((s - step) % total) + total) % total;
    return d < BUSY_AFTER || d >= total - BUSY_BEFORE;
  }).length >= BUSY_NOTES;
  let pushed = -1; // the bar line a push is already holding a chord over
  for (let bar = 0; bar < bars; bar++) {
    const start = bar * stepsPerBar;
    // Meters other than 4/4 get one held chord a bar.
    const slots = stepsPerBar === 16 ? (bars > 1 && bar % 2 === 1 ? rhythm.b : rhythm.a) : [{ pos: 0, len: stepsPerBar - 2, vel: 0.36 }];
    for (const slot of slots) {
      const step = start + slot.pos;
      if (slot.push) {
        const target = (start + stepsPerBar) % total;
        // Only push into a different chord: an anticipation of the same chord is just clutter.
        if (changes[at(target)].chord === changes[at(step)].chord) continue;
        // Held over the bar line, but let go before the next bar's own change.
        add(step, Math.min(slot.len, stepsPerBar - slot.pos + clearAfter(target)), slot.vel, at(target));
        pushed = target;
        continue;
      }
      if (slot.pos === 0 && pushed === start) continue; // still ringing from the push
      // Under a running line only the changes are struck.
      const fill = !changes.some(c => c.step === step);
      if (fill && busy(step)) continue;
      add(step, Math.min(slot.len, nextChange(step) - step), slot.vel, at(step));
      if (fill && hits.length > 0 && hits[hits.length - 1].step === step) hits[hits.length - 1].optional = true;
    }
  }
  // Every change is heard: add the chord where no hit lands on it or pushes into it.
  for (const [i, change] of changes.entries()) {
    const covering = hits.filter(h => (h.step >= change.step - 2 && h.step <= change.step + 1 && h.pitches.join() === (voicings[i]?.map(name).join() ?? "")));
    // A hit that is how a change is heard is never left out.
    for (const h of covering) delete h.optional;
    if (covering.length === 0) add(change.step, Math.min(4, nextChange(change.step) - change.step), 0.34, i);
  }
  // The last bar pushed into the top of the form: from the second pass on, the
  // downbeat chord is already ringing and is not struck again.
  if (pushed === 0) {
    for (const h of hits) {
      if (h.step === 0) h.tied = true;
      if (h.step >= total - 2 && h.step + h.lengthSteps > total) h.seamPush = true;
    }
  }
  return hits.sort((x, y) => x.step - y.step);
}
