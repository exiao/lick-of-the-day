// Listening to a generated bed: how hard it swings, and whether its harmony
// follows the lick's chord chart. Both take the tempo and the downbeat as known
// (see downbeat.ts). Pure functions over raw samples.

const FRAME_SECONDS = 0.005;
const SWING_SECONDS = 30;
const BINS = 96;

/**
 * Where the off-beat falls inside each strong + weak pair of the bed, as a
 * fraction of the pair: 0.5 is straight, 0.667 is triplet swing. `grid` is the
 * subdivision that swings (8ths, or 16ths for a pocket groove). Null when the
 * bed has no clear off-beat to measure.
 */
export function measureSwing(samples: Float32Array, sampleRate: number, bpm: number, offset: number, grid: "8n" | "16n"): number | null {
  const hop = Math.max(1, Math.round(sampleRate * FRAME_SECONDS));
  const first = Math.round(offset * sampleRate);
  const frames = Math.min(Math.floor((samples.length - first) / hop), Math.round(SWING_SECONDS / FRAME_SECONDS));
  const pair = ((60 / bpm) * (grid === "16n" ? 0.5 : 1)) / (hop / sampleRate); // frames per pair
  if (frames < pair * 16) return null;
  // Energy of the differenced signal: the cymbals and hats that carry the swing, not the bass.
  const energy = new Float64Array(frames);
  for (let f = 0, i = first; f < frames; f++) {
    let e = 0;
    for (let n = 0; n < hop; n++, i++) {
      const d = samples[i] - (i > 0 ? samples[i - 1] : 0);
      e += d * d;
    }
    energy[f] = Math.log1p(1e5 * (e / hop));
  }
  const hist = new Float64Array(BINS);
  for (let f = 1; f < frames; f++) {
    const rise = energy[f] - energy[f - 1];
    if (rise > 0) hist[Math.floor(((f % pair) / pair) * BINS) % BINS] += rise;
  }
  const smooth = hist.map((_, b) => (hist[(b + BINS - 1) % BINS] + 2 * hist[b] + hist[(b + 1) % BINS]) / 4);
  const lo = Math.round(0.42 * BINS);
  const hi = Math.round(0.8 * BINS);
  let peak = lo;
  for (let b = lo; b <= hi; b++) if (smooth[b] > smooth[peak]) peak = b;
  const sorted = [...smooth].sort((a, b) => a - b);
  const median = sorted[BINS >> 1];
  const strong = Math.max(smooth[0], smooth[1], smooth[BINS - 1]);
  // A real off-beat stands clear of the floor and is not dwarfed by the beat itself.
  if (smooth[peak] <= 0 || smooth[peak] < 2.5 * median || smooth[peak] < 0.12 * strong) return null;
  let weight = 0;
  let centre = 0;
  for (let b = peak - 2; b <= peak + 2; b++) {
    weight += smooth[b];
    centre += smooth[b] * (b + 0.5);
  }
  // Onsets are binned by the frame they rise in; the beat's own peak sets the zero.
  let zeroWeight = 0;
  let zero = 0;
  for (let b = -3; b <= 3; b++) {
    const v = smooth[(b + BINS) % BINS];
    zeroWeight += v;
    zero += v * (b + 0.5);
  }
  const ratio = (centre / weight - (zeroWeight > 0 ? zero / zeroWeight : 0.5)) / BINS;
  return Math.min(0.75, Math.max(0.5, ratio));
}

/** Tone's transport swing amount (0 to 1) that puts the off-beat at `ratio` of the pair. */
export const swingAmount = (ratio: number) => Math.min(1, Math.max(0, (ratio - 0.5) * 3));

/** One chord of the chart: where it starts and how long it lasts, in beats from the top of the form. */
export interface ChartChord { beat: number; beats: number; root: number; third: 3 | 4 | null }

export interface Fit {
  /** 0 to 1: the share of the chart the band's bass and thirds agree with. */
  score: number;
  /** Beats to move the bed's downbeat by so its harmony lines up with the chart. */
  shiftBeats: number;
}

const DECIMATED_RATE = 5512;

/** Energy of each pitch class between two MIDI notes, over a stretch of (decimated) audio. */
function chroma(x: Float32Array, rate: number, from: number, to: number, lowMidi: number, highMidi: number): Float64Array {
  const out = new Float64Array(12);
  const n = to - from;
  if (n < 32) return out;
  for (let midi = lowMidi; midi <= highMidi; midi++) {
    // Goertzel: the energy at one frequency, with a Hann window.
    const w = (2 * Math.PI * 440 * 2 ** ((midi - 69) / 12)) / rate;
    const coeff = 2 * Math.cos(w);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const s = x[from + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1))) + coeff * s1 - s2;
      s2 = s1;
      s1 = s;
    }
    // Per sample squared, so stretches of different lengths can be compared.
    out[midi % 12] += (s1 * s1 + s2 * s2 - coeff * s1 * s2) / (n * n);
  }
  return out;
}

/**
 * How well a bed's harmony follows a chord chart. The bass says which root is
 * sounding at the start of each chord; the middle of the band says whether the
 * third is major or minor. Every half-bar shift of the bed is tried, because a
 * model that plays the right chords often starts its cycle on another bar.
 * Null when the bed is too short to hear the form once.
 */
export function chordFit(
  samples: Float32Array, sampleRate: number, bpm: number, offset: number, chart: ChartChord[], formBeats: number,
): Fit | null {
  if (chart.length === 0 || formBeats <= 0) return null;
  const step = Math.max(1, Math.floor(sampleRate / DECIMATED_RATE));
  const rate = sampleRate / step;
  const x = new Float32Array(Math.floor(samples.length / step));
  for (let i = 0; i < x.length; i++) {
    let sum = 0;
    for (let n = 0; n < step; n++) sum += samples[i * step + n];
    x[i] = sum / step;
  }
  const beat = (60 / bpm) * rate; // decimated samples per beat
  const at = (beats: number) => Math.round(offset * rate + beats * beat);
  const totalBeats = (x.length - offset * rate) / beat;
  if (totalBeats < formBeats) return null;

  const cache = new Map<string, Float64Array>();
  const heard = (fromBeat: number, beats: number, low: number, high: number) => {
    const key = `${fromBeat}|${beats}|${low}`;
    let c = cache.get(key);
    if (!c) cache.set(key, c = chroma(x, rate, at(fromBeat), Math.min(x.length, at(fromBeat + beats)), low, high));
    return c;
  };
  const scoreAt = (shift: number): number => {
    let got = 0;
    let of = 0;
    for (let pass = 0; shift + (pass + 1) * formBeats <= totalBeats + 1e-6; pass++) {
      for (const chord of chart) {
        const start = shift + pass * formBeats + chord.beat;
        // The root is stated as the chord arrives; a walking line moves off it after that.
        const bass = heard(start, Math.min(2, chord.beats), 28, 48);
        const top = Math.max(...bass);
        let match = 0;
        if (top > 0) {
          if (bass[chord.root] === top) match = 1;
          else if (bass[chord.root] >= 0.6 * top) match = 0.5;
        }
        if (match > 0 && chord.third !== null) {
          const mid = heard(start, chord.beats, 48, 72);
          const mine = mid[(chord.root + chord.third) % 12];
          const other = mid[(chord.root + (chord.third === 4 ? 3 : 4)) % 12];
          const all = mid.reduce((s, v) => s + v, 0);
          // The band is playing the other third (minor under a major chord, or the reverse).
          if (other > 2 * mine && other > 0.12 * all) match *= 0.3;
          // No third to be heard (nothing above the bass, or nothing on that note): a bass alone does not make the chord.
          else if (all < 0.005 * bass.reduce((s, v) => s + v, 0) || mine < 0.03 * all) match *= 0.5;
        }
        got += match * chord.beats;
        of += chord.beats;
      }
    }
    return of > 0 ? got / of : 0;
  };
  let best: Fit = { score: -1, shiftBeats: 0 };
  for (let shift = 0; shift < formBeats && shift + formBeats <= totalBeats + 1e-6; shift += 2) {
    const score = scoreAt(shift);
    if (score > best.score + 1e-9) best = { score, shiftBeats: shift };
  }
  return best.score < 0 ? null : best;
}

/** Two beats this far (dB) under the groove's level are an intro, a break or the ending. */
const SPARSE_DB = 6;

/**
 * The bars (of `bars`, each `barSeconds` long from `from`) where the drummer
 * thins out or stops for two beats or more, judged two beats at a time a beat
 * apart, so a break across a bar line counts against both bars. Judged on the
 * top end (hats, ride, snare), which a sparse intro leaves out even when its
 * kick is there, against the groove's level: the busier quarter of the take.
 */
export function quietBars(samples: Float32Array, sampleRate: number, from: number, barSeconds: number, bars: number): number[] {
  const power = (t0: number, t1: number) => {
    const a = Math.max(1, Math.round(t0 * sampleRate));
    const b = Math.min(samples.length, Math.round(t1 * sampleRate));
    let sum = 0;
    // A first difference stands in for a high-pass: it weighs the top end.
    for (let i = a; i < b; i++) sum += (samples[i] - samples[i - 1]) ** 2;
    return b > a ? sum / (b - a) : 0;
  };
  const beat = barSeconds / 4;
  const beats = Array.from({ length: bars * 4 }, (_, k) => power(from + k * beat, from + (k + 1) * beat));
  const pairs = beats.slice(0, -1).map((p, k) => 10 * Math.log10((p + beats[k + 1]) / 2 + 1e-12));
  if (pairs.length === 0) return [];
  const groove = [...pairs].sort((a, b) => a - b)[Math.floor(pairs.length * 0.75)];
  const quiet = new Set<number>();
  pairs.forEach((db, k) => {
    if (db < groove - SPARSE_DB) { quiet.add(Math.floor(k / 4)); quiet.add(Math.floor((k + 1) / 4)); }
  });
  return [...quiet].sort((a, b) => a - b);
}
