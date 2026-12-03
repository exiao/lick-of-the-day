// Where beat one falls in a piece of generated music whose tempo is known.

const FRAME_SECONDS = 0.005;
const ANALYSE_SECONDS = 24;

/**
 * Seconds into `samples` where beat one of the first bar with music in it falls
 * (null when the audio is too short or has no pulse), given the tempo the
 * music was generated at. The tempo is trusted (the model holds it); this finds
 * the phase: first which instant the beats land on (note onsets across the
 * whole band), then which of the four beats carries the low end (kick and bass
 * mark beat one, with beat three as a weaker echo).
 */
export function findDownbeat(samples: Float32Array, sampleRate: number, bpm: number): number | null {
  const hop = Math.max(1, Math.round(sampleRate * FRAME_SECONDS));
  const frames = Math.min(Math.floor(samples.length / hop), Math.round(ANALYSE_SECONDS / FRAME_SECONDS));
  const beat = 60 / bpm / (hop / sampleRate); // frames per beat
  if (frames < beat * 8) return null;

  // Per-frame energy of the full signal and of the low band (one-pole lowpass near 150 Hz).
  const full = new Float64Array(frames);
  const low = new Float64Array(frames);
  const k = 1 - Math.exp((-2 * Math.PI * 150) / sampleRate);
  let lp = 0;
  for (let f = 0, i = 0; f < frames; f++) {
    let e = 0;
    let el = 0;
    for (let n = 0; n < hop; n++, i++) {
      const s = samples[i];
      lp += k * (s - lp);
      e += s * s;
      el += lp * lp;
    }
    full[f] = Math.log1p(1e4 * (e / hop));
    // Amplitude, not log energy: the louder of two kicks should win the bar line.
    low[f] = Math.sqrt(el / hop);
  }
  // Onset strength: how much each frame rises above the one before.
  const rise = (v: Float64Array) => v.map((x, f) => (f === 0 ? 0 : Math.max(0, x - v[f - 1])));
  const onsets = rise(full);
  const lowOnsets = rise(low);
  // Strength around a (fractional) frame, forgiving 10 ms of looseness.
  const near = (v: Float64Array, at: number) => {
    const c = Math.round(at);
    let best = 0;
    for (let f = Math.max(0, c - 2); f <= Math.min(frames - 1, c + 2); f++) best = Math.max(best, v[f]);
    return best;
  };

  let phase = 0;
  let bestScore = -1;
  for (let p = 0; p < beat; p++) {
    let score = 0;
    for (let at = p; at < frames; at += beat) score += near(onsets, at);
    if (score > bestScore) {
      bestScore = score;
      phase = p;
    }
  }
  // The forgiving search lands up to two frames early; settle on the exact frame.
  const exact = (p: number) => {
    let score = 0;
    for (let at = p; at < frames; at += beat) score += onsets[Math.min(frames - 1, Math.max(0, Math.round(at)))];
    return score;
  };
  for (let p = phase - 2, coarse = phase, top = -1; p <= coarse + 2; p++) {
    const score = exact(p);
    if (score > top) {
      top = score;
      phase = p;
    }
  }
  let one = 0;
  bestScore = -1;
  for (let b = 0; b < 4; b++) {
    // Average over whole bars only, so a candidate that starts earlier gains nothing.
    let score = 0;
    let barsHeard = 0;
    for (let at = phase + b * beat; at + 2 * beat < frames; at += 4 * beat, barsHeard++) {
      score += near(lowOnsets, at) + 0.5 * near(lowOnsets, at + 2 * beat);
    }
    score /= Math.max(1, barsHeard);
    if (score > bestScore) {
      bestScore = score;
      one = b;
    }
  }
  // No onsets at all: silence, or nothing with a pulse.
  if (onsets.every(v => v === 0)) return null;
  // The phase search answers within the first bar; move on to the first bar that has music in it.
  let loudest = 0;
  for (const v of full) loudest = Math.max(loudest, v);
  let audible = 0;
  while (audible < frames && full[audible] < 0.25 * loudest) audible++;
  let at = phase + one * beat;
  while (at + beat < audible) at += 4 * beat;
  return Math.max(0, (at * hop) / sampleRate);
}
