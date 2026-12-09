// The AI band: a generated backing track ("bed") that loops under a lick.
// Shared by the Pages functions, the jam-room logic and the browser.
//
// The music model is asked for an exact tempo and holds it (measured within
// 0.1%), so the bed is never stretched: the room's tempo is the bed's tempo.
// Asked for a chord chart it follows some of it some of the time, so a full band
// is checked against the chart in the browser (src/audio/listen.ts). A drums-only
// bed has no pitches to get wrong: the app plays the bass and chords over it.

/** A bed as the room shares it. The audio itself is at bedUrl(id). */
export type BedKind = "band" | "drums";

export interface Bed {
  id: string;
  /** "band": the whole rhythm section. "drums": drums only; the app plays bass and chords. */
  kind: BedKind;
  bpm: number;
  /** Whole bars of music available from `offset`. */
  bars: number;
  /** Seconds into the audio where beat one of a bar falls. */
  offset: number;
  /** Playback speed that brings a take that came back slightly off-tempo onto `bpm` (1 when it is on). */
  rate: number;
  /**
   * The swing the drummer was heard playing (0 straight, 0.5 triplet, as the
   * transport's swing amount), or null when it could not be measured. While the
   * bed plays, everything swings by this instead of the swing knob.
   */
  swing: number | null;
  /**
   * Bars (from `offset`, at the take's own tempo) where the drummer thins out or
   * stops: a sparse intro, a break, the ending. The loop skips the stretches
   * that hold one. Measured once by the player who called the band and shared,
   * so every player in a room loops the same stretches. Missing from beds
   * shared before it was measured.
   */
  quiet?: number[];
}

/** A full band may be re-pitched by this much (7 cents) to fix its tempo; drums by 4%. */
export const MAX_RATE_SHIFT = { band: 0.004, drums: 0.04 } as const;

export const BED_ID = /^[a-z0-9]{12,32}$/;
export const bedUrl = (id: string) => `/api/bed/${id}`;
/**
 * What a bed is comes from its id, which only the server makes: a player in a
 * room cannot pass a full band off as drums and have everyone's bass and comp
 * play over it. Drum ids start with "k" (kit); every other id, including the
 * plain hex ids made before beds had kinds, is a full band.
 */
export const bedKind = (id: string): BedKind => (id.startsWith("k") ? "drums" : "band");

/** Keep a bed only if every field is well formed (it arrives from other players). */
export function cleanBed(value: unknown): Bed | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const { id, bpm, bars, offset, rate = 1, swing = null, quiet = [] } = value as Record<string, unknown>;
  if (typeof id !== "string" || !BED_ID.test(id)) return undefined;
  const kind = bedKind(id);
  if (!Number.isInteger(bpm) || (bpm as number) < 40 || (bpm as number) > 240) return undefined;
  if (!Number.isInteger(bars) || (bars as number) < 1 || (bars as number) > 64) return undefined;
  if (typeof offset !== "number" || !(offset >= 0 && offset <= 20)) return undefined;
  if (typeof rate !== "number" || !(Math.abs(rate - 1) <= MAX_RATE_SHIFT[kind])) return undefined;
  if (swing !== null && (typeof swing !== "number" || !(swing >= 0 && swing <= 1))) return undefined;
  if (!Array.isArray(quiet) || !quiet.every(b => Number.isInteger(b) && b >= 0 && b < (bars as number))) return undefined;
  return { id, kind, bpm: bpm as number, bars: bars as number, offset, rate, swing, quiet: [...new Set(quiet as number[])].sort((a, b) => a - b) };
}

const STYLES: Record<string, string> = {
  jazz: "small-group jazz: brushed drums with a swung ride cymbal, walking upright bass, soft piano comping",
  blues: "slow blues shuffle, laid-back live band: brushed drums with a swung ride, warm upright bass, Hammond organ pads and sparse electric piano",
  funk: "tight funk: dry punchy drums with sixteenth-note hi-hats, syncopated electric bass, clavinet and muted rhythm guitar",
  rnb: "neo-soul pocket, warm and intimate: crisp dry drums with ghost snares, round electric bass, Rhodes electric piano chords, light shaker",
  bossa: "bossa nova: soft rim clicks and brushes, nylon-string guitar comping, gentle upright bass, light shaker",
};
const DRUM_STYLES: Record<string, string> = {
  jazz: "bebop swing jazz drumming: the ride cymbal plays the swing pattern (ding, ding-a-ding) with triplet swung eighth notes all the way through, hi-hat closing on two and four, feathered bass drum, no straight eighth notes",
  blues: "slow blues shuffle drumming in a 12/8 triplet feel: a shuffled hi-hat or ride (long-short, long-short), backbeat on two and four, no straight eighth notes",
  funk: "a funk drummer: tight dry kit, straight sixteenth-note hi-hats, ghost notes on the snare, a syncopated kick",
  rnb: "a neo-soul drummer in the pocket: crisp dry kit, ghost snares, a lazy kick, light shaker",
  bossa: "a bossa nova drummer: straight eighth notes, soft cross-stick rim clicks, brushes, light shaker",
};
const KEY = /^([A-G])([b#]?)(m?)$/;
// A chord symbol made only of the pieces chord symbols are made of, so no other words reach the prompt.
const CHORD = /^([A-G])([b#]?)((?:maj|min|dim|aug|sus|add|alt|dom|m|M|b|#|\+|\d){0,8})$/;

/**
 * A lick's chart as the band endpoint accepts it: brackets and slash basses
 * dropped ("C7(b9)" is "C7b9", "Cmaj7/G" is "Cmaj7"), and any chord it would
 * refuse left out, so an unusual symbol never stops the band being called.
 */
export function bedChart(chords: BedChord[], bars: number): BedChord[] {
  return chords
    .map(c => ({ chord: c.chord.replace(/[()]/g, "").replace(/\/.*$/, ""), bar: c.bar, beat: c.beat }))
    .filter(c => CHORD.test(c.chord) && Number.isInteger(c.bar) && c.bar >= 1 && c.bar <= bars && c.beat >= 1 && c.beat < 5 && (c.beat * 2) % 1 === 0);
}

/** One chord of the lick's chart, as the band is told it. */
export interface BedChord { chord: string; bar: number; beat: number }

export interface BedRequest {
  genre: string;
  /** Lick key, e.g. "Bb" or "F#m". */
  key: string;
  tempo: number;
  /** Bars in the lick's form. */
  bars: number;
  kind: BedKind;
  /** The lick's chord chart (a full band is asked to play it). */
  chords: BedChord[];
}

/** Longest audio asked for: the provider bills by the minute. */
const MAX_SECONDS = 58;
/** Room for the music to settle before the first bar that is used. */
const LEAD_SECONDS = 4;

/** Validate a request: only these checked values ever reach the prompt. */
export function cleanBedRequest(value: unknown): BedRequest | null {
  if (!value || typeof value !== "object") return null;
  const { genre, key, tempo, bars, kind = "band", chords = [] } = value as Record<string, unknown>;
  if (kind !== "band" && kind !== "drums") return null;
  if (!Array.isArray(chords) || chords.length > 32) return null;
  const chart: BedChord[] = [];
  for (const c of chords) {
    if (!c || typeof c !== "object") return null;
    const { chord, bar, beat } = c as Record<string, unknown>;
    if (typeof chord !== "string" || !CHORD.test(chord)) return null;
    // Inside the requested form, on a beat or the "and" of one.
    if (!Number.isInteger(bar) || (bar as number) < 1 || (bar as number) > (typeof bars === "number" ? bars : 0)) return null;
    if (typeof beat !== "number" || !(beat >= 1 && beat < 5) || (beat * 2) % 1 !== 0) return null;
    chart.push({ chord, bar: bar as number, beat });
  }
  if (typeof genre !== "string" || !Object.hasOwn(STYLES, genre)) return null;
  if (typeof key !== "string" || !KEY.test(key)) return null;
  if (!Number.isInteger(tempo) || (tempo as number) < 50 || (tempo as number) > 200) return null;
  if (!Number.isInteger(bars) || ![2, 4, 6, 8].includes(bars as number)) return null;
  return { genre, key, tempo: tempo as number, bars: bars as number, kind, chords: chart };
}

/** Seconds of music to ask for: as many passes of the form as fit (up to four). */
export function bedSeconds({ tempo, bars }: BedRequest): number {
  const form = (bars * 4 * 60) / tempo;
  const passes = Math.max(1, Math.min(4, Math.floor((MAX_SECONDS - LEAD_SECONDS) / form)));
  return Math.min(MAX_SECONDS, Math.ceil(LEAD_SECONDS + passes * form));
}

const flat = (accidental: string) => (accidental === "b" ? " flat" : accidental === "#" ? " sharp" : "");

/** A chord symbol in words a music model reads: "Bb13" is "B flat dominant 13". */
export function chordWords(symbol: string): string {
  const m = CHORD.exec(symbol);
  if (!m) return symbol;
  const q = m[3];
  const alter = (rest: string) => rest
    .replace(/sus4?/g, " suspended 4").replace(/alt/g, " altered")
    .replace(/b(\d+)/g, " flat $1").replace(/#(\d+)/g, " sharp $1").replace(/\+/g, " sharp 5");
  let quality: string;
  let found: RegExpExecArray | null;
  if (/^(m7b5|min7b5)/.test(q)) quality = "half-diminished 7";
  else if (/^dim/.test(q)) quality = "diminished 7";
  else if ((found = /^(maj|M)(\d*)(.*)$/.exec(q))) quality = `major ${found[2]}${alter(found[3])}`;
  else if ((found = /^(min|m)(\d*)(.*)$/.exec(q))) quality = `minor ${found[2]}${alter(found[3])}`;
  else if ((found = /^(?:dom)?(7|9|11|13)(.*)$/.exec(q))) quality = `dominant ${found[1]}${alter(found[2])}`;
  else if ((found = /^6(.*)$/.exec(q))) quality = `major 6${alter(found[1])}`;
  else quality = `major${alter(q)}`;
  return `${m[1]}${flat(m[2])} ${quality}`.replace(/\s+/g, " ").trim();
}

const ALWAYS = "from the very first beat, no intro, no breaks, no stops, no fills that break the pulse, no ending, no fade out, no vocals.";

export function bedPrompt({ genre, key, tempo, bars, kind, chords }: BedRequest): string {
  if (kind === "drums") {
    return `Drums-only backing track for a soloist to play over: ${DRUM_STYLES[genre]}. ${tempo} BPM, 4/4. `
      + "Drums and percussion only: no bass, no piano, no keyboards, no guitar, no chords, no melody, no pitched instruments at all. "
      + `A steady groove ${ALWAYS}`;
  }
  const [, letter, accidental, minor] = KEY.exec(key)!;
  const name = `${letter}${flat(accidental)} ${minor ? "minor" : "major"}`;
  const chart = chords.length === 0 ? "" : ` Chord progression, repeating every ${bars} bars: `
    + chords.map(c => `bar ${c.bar}${c.beat > 1 ? (c.beat % 1 ? ` the and of beat ${Math.floor(c.beat)}` : ` beat ${c.beat}`) : ""} ${chordWords(c.chord)}`).join(", ")
    + ". The bass plays the root of each chord as it arrives, and the band plays no other chords.";
  return `Instrumental backing track for a soloist, ${STYLES[genre]}. ${tempo} BPM, 4/4, key of ${name}.${chart} `
    + `A steady groove that stays in that key, full band ${ALWAYS.replace("no vocals.", "no lead melody, no solo, no vocals.")}`;
}
