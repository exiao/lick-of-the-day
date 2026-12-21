// Browser side of the AI band (see functions/_shared/bed.ts): ask for a bed,
// load its audio, and find where beat one falls so it can loop under a lick.
import { bedKind, bedUrl, MAX_RATE_SHIFT, type Bed, type BedChord, type BedRequest } from "../../functions/_shared/bed";
import { getTone, loadTone } from "../utils/tone-loader";
import { chordRootPc, chordToneIntervals } from "../utils/chords";
import { findDownbeat, findTempo } from "./downbeat";
import { chordFit, measureSwing, quietBars, swingAmount, type ChartChord } from "./listen";

/**
 * How the band is called. "drums": AI drums, and the app plays the bass and
 * chords from the chart. "band": the whole band is AI, kept only if it follows
 * the chart. "auto": try the whole band, and fall back to AI drums if it does not.
 */
export type BandMode = "drums" | "band" | "auto";
/** A full band is kept when its bass and thirds agree with this share of the chart. */
export const FIT_NEEDED = 0.75;

/** A lick's chord chart as the listener wants it: starts and lengths in beats. */
export function chartOf(chords: BedChord[], bars: number): ChartChord[] {
  const total = bars * 4;
  const sorted = chords
    .map(c => ({ beat: (c.bar - 1) * 4 + (c.beat - 1), chord: c.chord }))
    .filter(c => c.beat >= 0 && c.beat < total && chordRootPc(c.chord) !== null)
    .sort((a, b) => a.beat - b.beat);
  return sorted.map((c, i): ChartChord => {
    const third = chordToneIntervals(c.chord)[1];
    return {
      beat: c.beat,
      beats: (sorted[i + 1]?.beat ?? total) - c.beat,
      root: chordRootPc(c.chord)!,
      third: third === 3 || third === 4 ? third : null,
    };
  }).filter(c => c.beats > 0);
}

/** A bed ready to play: its shared description plus the decoded audio. */
export interface BedAudio extends Bed {
  buffer: AudioBuffer;
}

async function decode(id: string): Promise<AudioBuffer> {
  const res = await fetch(bedUrl(id));
  if (!res.ok) throw new Error(`The band's audio is gone (${res.status}).`);
  await loadTone();
  return getTone().getContext().rawContext.decodeAudioData(await res.arrayBuffer());
}

/** Load the audio of a bed someone else called. */
export async function loadBed(bed: Bed): Promise<BedAudio> {
  return { ...bed, buffer: await decode(bed.id) };
}

/** What the band came back with, and what the listener heard in it. */
export interface BandTake extends BedAudio {
  /** How well a full band followed the chart (0 to 1); null for drums. */
  fit: number | null;
}

async function take(request: BedRequest, grid: "8n" | "16n"): Promise<BandTake> {
  const res = await fetch("/api/bed", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) });
  const data = (await res.json().catch(() => null)) as { id?: string; bpm?: number; error?: string } | null;
  if (!res.ok || !data?.id || !data.bpm) throw new Error(data?.error ?? "The band could not make it. Try again.");
  const buffer = await decode(data.id);
  const samples = buffer.getChannelData(0);
  // The tempo the take is really at; the bed is played a touch faster or slower to land on the room's.
  const heard = findTempo(samples, buffer.sampleRate, data.bpm);
  if (heard === null) throw new Error("The band did not hold the tempo. Try again.");
  const rate = Math.round((data.bpm / heard) * 1e5) / 1e5;
  if (Math.abs(rate - 1) > MAX_RATE_SHIFT[request.kind]) throw new Error("The band did not hold the tempo. Try again.");
  let offset = findDownbeat(samples, buffer.sampleRate, heard);
  if (offset === null) throw new Error("The band's take had no beat to follow. Try again.");
  let fit: number | null = null;
  if (request.kind === "band") {
    const follows = chordFit(samples, buffer.sampleRate, heard, offset, chartOf(request.chords, request.bars), request.bars * 4);
    if (follows) {
      fit = follows.score;
      // Start on the bar where the band's chords line up with the lick's.
      offset += (follows.shiftBeats * 60) / heard;
    }
  }
  const bars = Math.floor(((buffer.duration - offset) * heard) / 240);
  if (bars < request.bars) throw new Error("The band's take was too short. Try again.");
  const swingRatio = measureSwing(samples, buffer.sampleRate, heard, offset, grid);
  console.info(`[band] take ${JSON.stringify({ kind: request.kind, asked: data.bpm, heard, offset, bars, fit, swingRatio })}`);
  // The app's parts swing as hard as the drummer was heard to: its off-beats are where theirs go.
  const swing = swingRatio === null ? null : Math.round(swingAmount(swingRatio) * 100) / 100;
  const rounded = Math.round(offset * 1000) / 1000;
  const quiet = quietBars(samples, buffer.sampleRate, rounded, 240 / heard, bars);
  return { id: data.id, kind: bedKind(data.id), bpm: data.bpm, bars, offset: rounded, rate, swing, quiet, buffer, fit };
}

/**
 * Ask the band for a new bed for this lick. Takes several seconds and costs
 * money (twice, when "auto" has to fall back to drums). `grid` is the
 * subdivision the lick's groove swings on. `wholeChart` says `request.chords`
 * is the lick's complete chart: a full band is only judged against all of it.
 */
export async function callBand(request: Omit<BedRequest, "kind">, mode: BandMode, grid: "8n" | "16n", wholeChart: boolean): Promise<BandTake> {
  if (mode === "drums") return take({ ...request, kind: "drums" }, grid);
  if (!wholeChart || request.chords.length === 0) {
    // Some of the lick's chords cannot be put to the band, so its take could not be checked.
    if (mode === "band") throw new Error("The full band cannot read this lick's chords.");
    return take({ ...request, kind: "drums" }, grid);
  }
  const band = await take({ ...request, kind: "band" }, grid).catch((err: unknown) => {
    if (mode === "band") throw err;
    return null; // "auto": a take that cannot be used falls back to drums like one that does not fit
  });
  if (band && band.fit !== null && band.fit >= FIT_NEEDED) return band;
  if (mode === "band") throw new Error("The band did not follow this lick's changes. Try again.");
  return take({ ...request, kind: "drums" }, grid);
}
