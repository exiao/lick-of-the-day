import { describe, expect, it } from "vitest";
import { findDownbeat, findTempo } from "./downbeat";

const SR = 22050;

/** A drum loop: kick on beats one and three, snare on two and four, hats on the eighths. */
function loop(bpm: number, firstDownbeat: number, seconds = 20): Float32Array {
  const out = new Float32Array(Math.round(seconds * SR));
  const beat = 60 / bpm;
  const hit = (at: number, hz: number, decay: number, gain: number) => {
    const start = Math.round(at * SR);
    for (let i = 0; i < SR * 0.15 && start + i < out.length; i++) {
      if (start + i >= 0) out[start + i] += gain * Math.sin((2 * Math.PI * hz * i) / SR) * Math.exp(-i / (SR * decay));
    }
  };
  for (let b = -8; firstDownbeat + b * beat < seconds; b++) {
    const at = firstDownbeat + b * beat;
    const inBar = ((b % 4) + 4) % 4;
    if (inBar === 0) hit(at, 55, 0.05, 1);
    if (inBar === 2) hit(at, 55, 0.05, 0.7);
    if (inBar === 1 || inBar === 3) hit(at, 1800, 0.02, 0.6);
    hit(at, 7000, 0.006, 0.25);
    hit(at + beat / 2, 7000, 0.006, 0.25);
  }
  return out;
}

describe("findDownbeat", () => {
  it("finds beat one to within 10 ms, wherever in the bar the audio starts", () => {
    for (const [bpm, at] of [[90, 0.37], [80, 0.02], [120, 1.2], [66, 2.9]] as const) {
      const bar = 240 / bpm;
      const found = findDownbeat(loop(bpm, at), SR, bpm)!;
      // Any bar line is a correct answer; measure the distance to the nearest one.
      const off = ((found - at) % bar + bar) % bar;
      expect(Math.min(off, bar - off), `${bpm} BPM, beat one at ${at}s, found ${found.toFixed(3)}s`).toBeLessThan(0.01);
    }
  });

  it("does not mistake the louder backbeat for beat one", () => {
    const bpm = 100;
    const found = findDownbeat(loop(bpm, 0.5), SR, bpm)!;
    const beatsFromOne = ((found - 0.5) / (60 / bpm)) % 4;
    expect(Math.round((beatsFromOne + 4) % 4) % 4).toBe(0);
  });

  it("skips a silent lead-in to the first bar that has music in it", () => {
    const bpm = 120;
    const audio = loop(bpm, 4.25);
    audio.fill(0, 0, Math.round(4.2 * SR));
    expect(findDownbeat(audio, SR, bpm)!).toBeCloseTo(4.25, 1);
  });

  it("answers null for silence and for audio too short to hold two bars", () => {
    expect(findDownbeat(new Float32Array(SR), SR, 90)).toBeNull();
    expect(findDownbeat(new Float32Array(20 * SR), SR, 90)).toBeNull();
  });
});

describe("findDownbeat with even eighths", () => {
  it("takes the beat the music starts on when the off-beat is hit just as hard", () => {
    // A ride playing straight eighths with the off-beat a little louder, and only a soft kick on beat one.
    const bpm = 132;
    const beat = 60 / bpm;
    const out = new Float32Array(SR * 20);
    const hit = (at: number, hz: number, decay: number, gain: number) => {
      const start = Math.round(at * SR);
      for (let i = 0; i < SR * 0.1 && start + i < out.length; i++) out[start + i] += gain * Math.sin((2 * Math.PI * hz * i) / SR) * Math.exp(-i / (SR * decay));
    };
    for (let b = 0; 0.03 + b * beat < 19.5; b++) {
      hit(0.03 + b * beat, 7000, 0.006, 0.25);
      hit(0.03 + (b + 0.5) * beat, 7000, 0.006, 0.3);
      if (b % 4 === 0) hit(0.03 + b * beat, 55, 0.05, 0.3);
    }
    const found = findDownbeat(out, SR, bpm)!;
    const beats = (found - 0.03) / beat;
    expect(Math.abs(beats - Math.round(beats)) * beat).toBeLessThan(0.012);
  });
});

/** A busier kit: sixteenth hats, a syncopated kick, snare on two and four. */
function busy(bpm: number, seconds: number, accentsMove = false): Float32Array {
  const out = new Float32Array(Math.round(seconds * SR));
  const beat = 60 / bpm;
  const hit = (at: number, hz: number, decay: number, gain: number) => {
    const start = Math.round(at * SR);
    for (let i = 0; i < SR * 0.12 && start + i < out.length; i++) out[start + i] += gain * Math.sin((2 * Math.PI * hz * i) / SR) * Math.exp(-i / (SR * decay));
  };
  for (let b = 0; 0.2 + b * beat < seconds; b++) {
    const at = 0.2 + b * beat;
    // With accentsMove the loud hat is on the off-beat for the first half of the take, then on the beat.
    const loud = accentsMove && at < seconds / 2 ? 2 : 0;
    for (let q = 0; q < 4; q++) hit(at + (q * beat) / 4, 8000, 0.004, q === loud ? 0.5 : 0.18);
    if (b % 4 === 0 || b % 4 === 2) hit(at, 55, 0.05, 0.9);
    if (b % 4 === 1) hit(at + (3 * beat) / 4, 55, 0.05, 0.6);
    if (b % 2 === 1) hit(at, 1900, 0.02, 0.6);
  }
  return out;
}

describe("findTempo", () => {
  it("hears a take that came back a beat a minute slow, and leaves an on-tempo take alone", () => {
    expect(Math.abs(findTempo(loop(65, 0.4, 40), SR, 66)! - 65)).toBeLessThan(0.03);
    expect(Math.abs(findTempo(loop(121.5, 0.2, 40), SR, 120)! - 121.5)).toBeLessThan(0.05);
    expect(findTempo(loop(84, 0.3, 40), SR, 84)).toBe(84);
    expect(findTempo(new Float32Array(SR * 20), SR, 100)).toBe(100);
  });

  it("reports a take that is far off as far off, never as a small correction", () => {
    // 95 for 100 is beyond what playback may correct (4%): the caller must be able to see that.
    expect(Math.abs(findTempo(loop(95, 0.3, 40), SR, 100)! - 95)).toBeLessThan(0.1);
    // Outside the search altogether: no tempo in range holds from start to end,
    // so there is no answer, and never a small correction in the wrong direction.
    for (const kit of [loop, (bpm: number, _at: number, seconds: number) => busy(bpm, seconds)]) {
      for (const real of [91, 90, 88, 86, 109, 112, 115]) {
        const heard = findTempo(kit(real, 0.3, 43), SR, 100);
        expect(heard === null || Math.abs(100 / heard - 1) > 0.04, `${real} bpm heard as ${heard}`).toBe(true);
      }
    }
    // The busier kit a little off is still heard for what it is, even when the
    // drummer moves the accent from the off-beat to the beat halfway through.
    expect(Math.abs(findTempo(busy(98.5, 43), SR, 100)! - 98.5)).toBeLessThan(0.05);
    expect(Math.abs(findTempo(busy(98.5, 43, true), SR, 100)! - 98.5)).toBeLessThan(0.05);
  });
});
