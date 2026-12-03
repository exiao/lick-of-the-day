// The AI band: a generated backing track ("bed") that loops under a lick.
// Shared by the Pages functions, the jam-room logic and the browser.
//
// The music model is asked for an exact tempo and holds it (measured within
// 0.1%), so the bed is never stretched: the room's tempo is the bed's tempo.
// It does not follow a chord chart, so it is asked for the key and style only.

/** A bed as the room shares it. The audio itself is at bedUrl(id). */
export interface Bed {
  id: string;
  bpm: number;
  /** Whole bars of music available from `offset`. */
  bars: number;
  /** Seconds into the audio where beat one of a bar falls. */
  offset: number;
}

export const BED_ID = /^[a-z0-9]{12,32}$/;
export const bedUrl = (id: string) => `/api/bed/${id}`;

/** Keep a bed only if every field is well formed (it arrives from other players). */
export function cleanBed(value: unknown): Bed | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const { id, bpm, bars, offset } = value as Record<string, unknown>;
  if (typeof id !== "string" || !BED_ID.test(id)) return undefined;
  if (!Number.isInteger(bpm) || (bpm as number) < 40 || (bpm as number) > 240) return undefined;
  if (!Number.isInteger(bars) || (bars as number) < 1 || (bars as number) > 64) return undefined;
  if (typeof offset !== "number" || !(offset >= 0 && offset <= 20)) return undefined;
  return { id, bpm: bpm as number, bars: bars as number, offset };
}

const STYLES: Record<string, string> = {
  jazz: "small-group jazz: brushed drums with a swung ride cymbal, walking upright bass, soft piano comping",
  blues: "slow blues shuffle, laid-back live band: brushed drums with a swung ride, warm upright bass, Hammond organ pads and sparse electric piano",
  funk: "tight funk: dry punchy drums with sixteenth-note hi-hats, syncopated electric bass, clavinet and muted rhythm guitar",
  rnb: "neo-soul pocket, warm and intimate: crisp dry drums with ghost snares, round electric bass, Rhodes electric piano chords, light shaker",
  bossa: "bossa nova: soft rim clicks and brushes, nylon-string guitar comping, gentle upright bass, light shaker",
};
const KEY = /^([A-G])([b#]?)(m?)$/;

export interface BedRequest {
  genre: string;
  /** Lick key, e.g. "Bb" or "F#m". */
  key: string;
  tempo: number;
  /** Bars in the lick's form. */
  bars: number;
}

/** Longest audio asked for: the provider bills by the minute. */
const MAX_SECONDS = 58;
/** Room for the music to settle before the first bar that is used. */
const LEAD_SECONDS = 4;

/** Validate a request: only these checked values ever reach the prompt. */
export function cleanBedRequest(value: unknown): BedRequest | null {
  if (!value || typeof value !== "object") return null;
  const { genre, key, tempo, bars } = value as Record<string, unknown>;
  if (typeof genre !== "string" || !Object.hasOwn(STYLES, genre)) return null;
  if (typeof key !== "string" || !KEY.test(key)) return null;
  if (!Number.isInteger(tempo) || (tempo as number) < 50 || (tempo as number) > 200) return null;
  if (!Number.isInteger(bars) || ![2, 4, 6, 8].includes(bars as number)) return null;
  return { genre, key, tempo: tempo as number, bars: bars as number };
}

/** Seconds of music to ask for: as many passes of the form as fit (up to four). */
export function bedSeconds({ tempo, bars }: BedRequest): number {
  const form = (bars * 4 * 60) / tempo;
  const passes = Math.max(1, Math.min(4, Math.floor((MAX_SECONDS - LEAD_SECONDS) / form)));
  return Math.min(MAX_SECONDS, Math.ceil(LEAD_SECONDS + passes * form));
}

export function bedPrompt({ genre, key, tempo }: BedRequest): string {
  const [, letter, accidental, minor] = KEY.exec(key)!;
  const name = `${letter}${accidental === "b" ? " flat" : accidental === "#" ? " sharp" : ""} ${minor ? "minor" : "major"}`;
  return `Instrumental backing track for a soloist, ${STYLES[genre]}. ${tempo} BPM, 4/4, key of ${name}. `
    + "A steady groove that stays in that key, full band from the very first beat, no intro, no breaks, no stops, "
    + "no fills that break the pulse, no lead melody, no solo, no vocals.";
}
