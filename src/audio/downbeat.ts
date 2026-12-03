// The beat of a piece of generated music: its exact tempo, and where beat one falls.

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

  // Where the music starts.
  let loudest = 0;
  for (const v of full) loudest = Math.max(loudest, v);
  let audible = 0;
  while (audible < frames && full[audible] < 0.25 * loudest) audible++;

  let phase = 0;
  let bestScore = -1;
  const phaseScores: number[] = [];
  for (let p = 0; p < beat; p++) {
    let score = 0;
    for (let at = p; at < frames; at += beat) score += near(onsets, at);
    phaseScores.push(score);
    if (score > bestScore) {
      bestScore = score;
      phase = p;
    }
  }
  // A drummer playing even eighths gives two phases of nearly equal strength, the
  // beat and the off-beat. The music is asked to start on a beat, so of two
  // close candidates the one its first note falls on is the beat.
  const period = phaseScores.length;
  let start = -1;
  for (let d = -6; d <= 6; d++) {
    const p = (((Math.round(audible % beat) + d) % period) + period) % period;
    if (start < 0 || phaseScores[p] > phaseScores[start]) start = p;
  }
  if (start >= 0 && phaseScores[start] >= 0.7 * bestScore) phase = start;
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
  let at = phase + one * beat;
  while (at + beat < audible) at += 4 * beat;
  return Math.max(0, (at * hop) / sampleRate);
}

/**
 * The tempo the music is really at, given the tempo it was asked for. The model
 * usually holds the tempo it is given, but a take can come back a beat or two
 * per minute off, which drifts audibly within a couple of bars. Searches 8%
 * either side, wider than any correction the caller accepts, so a take that is
 * far off is reported as far off instead of as the nearest tempo in range.
 * Answers `bpm` itself unless another tempo fits clearly better, and null when
 * another tempo fits better but does not hold from the start of the take to the
 * end (the take is somewhere out of range, or has no steady tempo): such a take
 * cannot be lined up at all.
 */
export function findTempo(samples: Float32Array, sampleRate: number, bpm: number): number | null {
  const hop = Math.max(1, Math.round(sampleRate * FRAME_SECONDS));
  const frames = Math.min(Math.floor(samples.length / hop), Math.round(40 / FRAME_SECONDS));
  const energy = new Float64Array(frames);
  for (let f = 0, i = 0; f < frames; f++) {
    let e = 0;
    for (let n = 0; n < hop; n++, i++) e += samples[i] * samples[i];
    energy[f] = Math.log1p(1e4 * (e / hop));
  }
  const rise = energy.map((x, f) => (f === 0 ? 0 : Math.max(0, x - energy[f - 1])));
  const onsets = rise.map((x, f) => (x + (rise[f - 1] ?? 0) + (rise[f + 1] ?? 0)) / 3);
  // How strongly onsets between two frames line up with a beat grid at this tempo, and at which phase.
  const grid = (tempo: number, from = 0, to = frames) => {
    const beat = 60 / tempo / (hop / sampleRate);
    let best = 0;
    let phase = 0;
    if (to - from < beat * 4) return { best, phase, beat };
    for (let p = 0; p < beat; p++) {
      let sum = 0;
      let count = 0;
      // Phases are counted from frame 0 whatever stretch is looked at, so two stretches can be compared.
      for (let at = p + Math.ceil((from - p) / beat) * beat; at < to; at += beat, count++) sum += onsets[Math.min(frames - 1, Math.round(at))];
      if (count > 0 && sum / count > best) {
        best = sum / count;
        phase = p;
      }
    }
    return { best, phase, beat };
  };
  const fit = (tempo: number) => grid(tempo).best;
  // A tempo the take is really at has something on nearly every beat, all the
  // way through: laid over each of six stretches, the one grid that fits the
  // whole take finds an onset (within 15 ms) on most of its beats. Each stretch
  // is judged on that one grid, so a drummer who moves an accent from the
  // off-beat to the beat is still in time. A wrong tempo only meets the music
  // every few beats (104 against a take at 91 agrees once in eight).
  const struck = [...onsets].filter(v => v > 0).sort((x, y) => x - y);
  const real = 0.2 * (struck[Math.floor(struck.length * 0.9)] ?? 0); // a fifth of a typical strong onset
  const holds = (tempo: number) => {
    const windows = 6;
    const size = Math.floor(frames / windows);
    const whole = grid(tempo);
    for (let w = 0; w < windows; w++) {
      let beats = 0;
      let met = 0;
      for (let at = whole.phase + Math.ceil((w * size - whole.phase) / whole.beat) * whole.beat; at < (w + 1) * size; at += whole.beat, beats++) {
        let near = 0;
        for (let d = -3; d <= 3; d++) near = Math.max(near, onsets[Math.min(frames - 1, Math.max(0, Math.round(at) + d))]);
        if (near > real) met++;
      }
      if (beats === 0 || met < 0.6 * beats) return false;
    }
    return true;
  };
  const asked = fit(bpm);
  let top = asked;
  let found = bpm;
  const scores: number[] = [];
  const search = (centre: number, span: number, step: number) => {
    for (let d = -span; d <= span + 1e-9; d += step) {
      const tempo = centre * (1 + d);
      const score = fit(tempo);
      scores.push(score);
      if (score > top) {
        top = score;
        found = tempo;
      }
    }
  };
  search(bpm, 0.08, 0.001);
  // A real tempo stands well clear of the others; a take with no tempo in range
  // (or none at all) gives a ragged top that is not worth correcting towards.
  const typical = [...scores].sort((a, b) => a - b)[scores.length >> 1];
  if (asked >= 0.95 * top) return bpm;
  if (found === bpm || top < 1.2 * typical) return bpm; // nothing stands out: trust what was asked for
  search(found, 0.001, 0.0001);
  return holds(found) ? found : null;
}
