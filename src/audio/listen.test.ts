import { describe, expect, it } from "vitest";
import { chordFit, measureSwing, swingAmount, type ChartChord, quietBars } from "./listen";

const SR = 22050;

function tone(out: Float32Array, at: number, seconds: number, hz: number, gain: number, decay = 0) {
  const start = Math.round(at * SR);
  for (let i = 0; i < seconds * SR && start + i < out.length; i++) {
    if (start + i >= 0) out[start + i] += gain * Math.sin((2 * Math.PI * hz * i) / SR) * (decay ? Math.exp(-i / (SR * decay)) : 1);
  }
}

/** Hats on every pair: the strong one on the grid, the weak one at `ratio` of the pair. */
function hats(bpm: number, pairBeats: number, ratio: number | null, offset = 0.3, seconds = 20): Float32Array {
  const out = new Float32Array(Math.round(seconds * SR));
  const pair = (60 / bpm) * pairBeats;
  for (let k = 0; offset + k * pair < seconds; k++) {
    tone(out, offset + k * pair, 0.05, 6500, 0.5, 0.006);
    if (k % (1 / pairBeats) === 0) tone(out, offset + k * pair, 0.15, 60, 0.8, 0.04); // kick on the beat
    if (ratio !== null) tone(out, offset + (k + ratio) * pair, 0.05, 6500, 0.3, 0.006);
  }
  return out;
}

describe("measureSwing", () => {
  it("hears straight, light and triplet swing on 8ths to within two points", () => {
    for (const ratio of [0.5, 0.58, 0.667, 0.72]) {
      const heard = measureSwing(hats(120, 1, ratio), SR, 120, 0.3, "8n");
      expect(heard, `ratio ${ratio}`).not.toBeNull();
      expect(Math.abs(heard! - ratio), `ratio ${ratio} heard ${heard}`).toBeLessThan(0.02);
    }
  });

  it("measures 16th swing on a 16th grid", () => {
    const heard = measureSwing(hats(84, 0.5, 0.6), SR, 84, 0.3, "16n");
    expect(Math.abs(heard! - 0.6)).toBeLessThan(0.02);
  });

  it("says nothing when the bed has no off-beat to measure", () => {
    expect(measureSwing(hats(120, 1, null), SR, 120, 0.3, "8n")).toBeNull();
    expect(measureSwing(new Float32Array(SR * 10), SR, 120, 0, "8n")).toBeNull();
  });

  it("turns a ratio into the transport's swing amount", () => {
    expect(swingAmount(0.5)).toBe(0);
    expect(swingAmount(2 / 3)).toBeCloseTo(0.5, 5);
    expect(swingAmount(0.4)).toBe(0);
  });
});

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

/** A band playing one chord per bar: bass on the root (walking off it after beat 2), a third and seventh above. */
function band(bpm: number, bars: { root: number; third: 3 | 4 }[], offset: number, passes: number, bassOnly = false): Float32Array {
  const bar = 240 / bpm;
  const out = new Float32Array(Math.round((offset + bars.length * passes * bar + 1) * SR));
  for (let b = 0; b < bars.length * passes; b++) {
    const { root, third } = bars[b % bars.length];
    const at = offset + b * bar;
    tone(out, at, bar / 2, hz(36 + root), 0.5);                 // root for two beats
    tone(out, at + bar / 2, bar / 4, hz(36 + ((root + 7) % 12)), 0.4); // then the fifth
    tone(out, at + (3 * bar) / 4, bar / 4, hz(36 + ((root + 2) % 12)), 0.4); // and a passing note
    if (!bassOnly) {
      tone(out, at, bar, hz(60 + ((root + third) % 12)), 0.2);
      tone(out, at, bar, hz(60 + ((root + 10) % 12)), 0.2);
    }
    for (let q = 0; q < 4; q++) tone(out, at + (q * bar) / 4, 0.1, 55, 0.6, 0.03); // kick
  }
  return out;
}

const chart = (chords: { root: number; third: 3 | 4 | null }[]): ChartChord[] => chords.map((c, i) => ({ beat: i * 4, beats: 4, ...c }));
const C = 0, F = 5, Ab = 8, G = 7;
const vamp = chart([{ root: C, third: 3 }, { root: F, third: 4 }, { root: C, third: 3 }, { root: F, third: 4 }]);

describe("chordFit", () => {
  it("passes a band that plays the chart", () => {
    const audio = band(84, [{ root: C, third: 3 }, { root: F, third: 4 }], 0.4, 6);
    const fit = chordFit(audio, SR, 84, 0.4, vamp, 16)!;
    expect(fit.score).toBeGreaterThan(0.9);
    expect(fit.shiftBeats % 8).toBe(0);
  });

  it("fails a band that plays F minor under F13", () => {
    const audio = band(84, [{ root: C, third: 3 }, { root: F, third: 3 }], 0.4, 6);
    expect(chordFit(audio, SR, 84, 0.4, vamp, 16)!.score).toBeLessThan(0.75);
  });

  it("fails a bass playing the right roots with no chords above it", () => {
    // Kept, it would mute the app's comp and leave the lick with no harmony at all.
    const audio = band(84, [{ root: C, third: 3 }, { root: F, third: 4 }], 0.4, 6, true);
    expect(chordFit(audio, SR, 84, 0.4, vamp, 16)!.score).toBeLessThan(0.75);
  });

  it("fails a band that wanders to other chords for half the form", () => {
    const audio = band(84, [{ root: C, third: 3 }, { root: F, third: 4 }, { root: Ab, third: 4 }, { root: G, third: 4 }], 0.4, 3);
    expect(chordFit(audio, SR, 84, 0.4, vamp, 16)!.score).toBeLessThan(0.75);
  });

  it("finds the bar where a band that starts its cycle late lines up with the chart", () => {
    const iiVI = chart([{ root: 2, third: 3 }, { root: G, third: 4 }, { root: C, third: 4 }, { root: 9, third: 4 }]);
    // The band starts on the chart's third bar.
    const audio = band(120, [{ root: C, third: 4 }, { root: 9, third: 4 }, { root: 2, third: 3 }, { root: G, third: 4 }], 0.2, 3);
    const fit = chordFit(audio, SR, 120, 0.2, iiVI, 16)!;
    expect(fit.score).toBeGreaterThan(0.9);
    expect(fit.shiftBeats).toBe(8);
  });

  it("has no opinion on a bed shorter than the form", () => {
    expect(chordFit(band(84, [{ root: C, third: 3 }], 0.4, 2), SR, 84, 0.4, vamp, 16)).toBeNull();
  });
});

describe("quietBars", () => {
  const rate = 8000;
  // Noise at a level per beat (1 s bars, so a quarter second a beat): a stand-in for a drummer's hats and snare.
  function take(levels: number[]): Float32Array {
    const x = new Float32Array(levels.length * rate / 4);
    let seed = 1;
    for (let i = 0; i < x.length; i++) {
      seed = (seed * 16807) % 2147483647;
      x[i] = levels[Math.floor(i / (rate / 4))] * (seed / 2147483647 - 0.5);
    }
    return x;
  }
  const even = (n: number) => Array<number>(n).fill(0.3);
  const stopped = (beats: number[]) => even(32).map((v, k) => (beats.includes(k) ? 0.01 : v));

  it("finds a sparse intro the drummer only comes in after", () => {
    expect(quietBars(take([...Array<number>(8).fill(0.05), ...even(24)]), rate, 0, 1, 8)).toEqual([0, 1]);
  });

  it("finds a two-beat stop inside a bar", () => {
    expect(quietBars(take(stopped([26, 27])), rate, 0, 1, 8)).toEqual([6]);
  });

  it("finds a two-beat stop across a bar line, against both bars", () => {
    expect(quietBars(take(stopped([11, 12])), rate, 0, 1, 8)).toEqual([2, 3]);
  });

  it("finds nothing in an even take, and counts bars from the downbeat", () => {
    expect(quietBars(take(even(32)), rate, 0, 1, 8)).toEqual([]);
    expect(quietBars(take([0.01, 0.01, ...even(30)]), rate, 0.5, 1, 7)).toEqual([]);
  });
});
