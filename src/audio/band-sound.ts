// The app's rhythm section as instruments: a sampled bass (upright for the
// swing genres, fingered electric for the pocket ones) and a comping keyboard
// that sits apart from the lead piano (a darker piano to one side, or an
// electric piano for neo-soul and funk).
//
// Tone is passed in (types-only import) so nothing here pulls Tone into the
// main bundle. Samples: public/samples/CREDITS.md.
import type * as Tone from "tone";
import type { Genre } from "../types/lick";
import type { GrooveBass } from "./drum-kit";

type ToneNS = typeof Tone;

export type BassKind = "upright" | "electric";
export type CompKind = "piano" | "electric-piano";

export const bassKindFor = (genre: Genre): BassKind => (genre === "rnb" || genre === "funk" ? "electric" : "upright");
export const compKindFor = (genre: Genre): CompKind => (genre === "rnb" || genre === "funk" ? "electric-piano" : "piano");

// One sample every two or three semitones over the bass register (E1 to C#3).
const BASS_SAMPLES: Record<BassKind, { base: string; urls: Record<string, string> }> = {
  upright: {
    base: "/samples/upright/",
    urls: { E1: "E1.mp3", G1: "G1.mp3", "A#1": "As1.mp3", C2: "C2.mp3", D2: "D2.mp3", "F#2": "Fs2.mp3", "G#2": "Gs2.mp3", A2: "A2.mp3", "C#3": "Cs3.mp3" },
  },
  electric: {
    base: "/samples/bass-electric/",
    urls: { E1: "E1.mp3", G1: "G1.mp3", "A#1": "As1.mp3", "C#2": "Cs2.mp3", E2: "E2.mp3", G2: "G2.mp3", "A#2": "As2.mp3", "C#3": "Cs3.mp3" },
  },
};

/**
 * A sampled bass. Until its samples have loaded, `fallback` (the synth bass)
 * plays instead, so the groove is never silent.
 */
export function createSampledBass(T: ToneNS, destination: Tone.InputNode, kind: BassKind, fallback: GrooveBass): GrooveBass {
  const { base, urls } = BASS_SAMPLES[kind];
  let ready = false;
  // A plucked string rings out on its own; the release only damps it at the note's end.
  const sampler = new T.Sampler({
    urls, baseUrl: base,
    attack: kind === "upright" ? 0.003 : 0.002,
    release: kind === "upright" ? 0.12 : 0.07,
    onload: () => { ready = true; },
    onerror: (err: Error) => console.warn(`[bass] ${kind} samples failed; staying on the synth bass:`, err),
  });
  // The upright's body is in the low mids; the electric is rounder and darker.
  const tone = new T.Filter({ type: "lowpass", frequency: kind === "upright" ? 2400 : 1600, rolloff: -12 });
  // Out of the kick's way: less of the 150-220 Hz bloom; the upright's pluck lives around 800 Hz.
  const mud = new T.Filter({ type: "peaking", frequency: kind === "upright" ? 190 : 165, Q: 1.4, gain: -2.5 });
  const pluck = new T.Filter({ type: "peaking", frequency: 800, Q: 1, gain: kind === "upright" ? 1.5 : 0 });
  const comp = new T.Compressor({ threshold: -20, ratio: 3, attack: 0.025, release: 0.1, knee: 6 });
  const levelDb = kind === "upright" ? -3 : -6;
  const out = new T.Gain(T.dbToGain(levelDb));
  let trimDb = 0;
  sampler.chain(mud, pluck, tone, comp, out);
  out.connect(destination);
  let last = -Infinity;
  let disposed = false;
  return {
    trigger(pitch, durationSec, time, velocity) {
      if (disposed) return;
      // The stand-in synth has its own output: the trim goes on its velocity.
      if (!ready) { fallback.trigger(pitch, durationSec, time, velocity * T.dbToGain(trimDb)); return; }
      const t = time <= last ? last + 0.0005 : time;
      last = t;
      // A soft note on a real string is darker as well as quieter: velocity as a curve, not a straight line.
      sampler.triggerAttackRelease(pitch, Math.max(0.05, durationSec), t, Math.min(1, Math.max(0.05, velocity)) ** 1.3);
    },
    setTrim(db, time) {
      if (disposed) return;
      trimDb = db;
      // Whatever an earlier run queued past this point no longer applies.
      out.gain.cancelScheduledValues(time);
      out.gain.setValueAtTime(T.dbToGain(levelDb + db), time);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const n of [sampler, mud, pluck, tone, comp, out]) n.dispose();
    },
  };
}

/**
 * The comping hand's channel: a little to the left, quieter and darker than the
 * lead so the chords sit under the line instead of on top of it.
 */
/** The lead piano's channel: clear of the bass, a little less boxy, a little more hammer, slightly right. */
export function createLeadChannel(T: ToneNS, destination: Tone.InputNode): Tone.InputNode {
  const low = new T.Filter({ type: "highpass", frequency: 120, rolloff: -12 });
  const box = new T.Filter({ type: "peaking", frequency: 360, Q: 1.2, gain: -1.5 });
  const air = new T.Filter({ type: "peaking", frequency: 4000, Q: 1, gain: 1.5 });
  const pan = new T.Panner({ pan: 0.12, channelCount: 2 }); // the piano samples are stereo
  low.chain(box, air, pan);
  pan.connect(destination);
  return low;
}

export function createCompChannel(T: ToneNS, destination: Tone.InputNode, kind: CompKind): { input: Tone.InputNode; dispose(): void } {
  const nodes: { dispose(): unknown }[] = [];
  const own = <N extends { dispose(): unknown }>(n: N): N => { nodes.push(n); return n; };
  // Two channels in, so an electric piano's chorus and tremolo keep their stereo.
  const pan = own(new T.Panner({ pan: -0.22, channelCount: 2 }));
  const gain = own(new T.Gain(T.dbToGain(kind === "piano" ? -6 : -5.5)));
  // The bass has the bottom: the hand starts above it.
  const low = own(new T.Filter({ type: "highpass", frequency: kind === "piano" ? 200 : 170, rolloff: -12 }));
  // A piano comp loses the top that would mask the lead; the electric piano has none to lose.
  const shelf = own(new T.Filter({ type: "lowpass", frequency: kind === "piano" ? 2800 : 5000, rolloff: -12 }));
  shelf.chain(low, gain, pan);
  pan.connect(destination);
  return { input: shelf, dispose: () => nodes.forEach(n => n.dispose()) };
}

/**
 * An electric piano (tine and bar, from two-operator FM, like the classic
 * digital "E. Piano"), with a slow stereo tremolo and a touch of chorus.
 */
export function createElectricPiano(T: ToneNS, destination: Tone.InputNode): Tone.PolySynth<Tone.FMSynth> & { startFx(): void } {
  const channel = createCompChannel(T, destination, "electric-piano");
  const tremolo = new T.Tremolo({ frequency: 4.2, depth: 0.28, spread: 120 });
  const chorus = new T.Chorus({ frequency: 0.6, delayTime: 3.5, depth: 0.25, wet: 0.3 });
  const warm = new T.Filter({ type: "lowpass", frequency: 4200, rolloff: -12 });
  const ep = new T.PolySynth(T.FMSynth, {
    harmonicity: 1,
    modulationIndex: 3.2,
    oscillator: { type: "sine" },
    // The tine: a bright knock that dies fast, over a sine that rings on.
    modulation: { type: "sine" },
    envelope: { attack: 0.002, decay: 2.2, sustain: 0.18, release: 0.45 },
    modulationEnvelope: { attack: 0.002, decay: 0.35, sustain: 0.06, release: 0.3 },
  });
  ep.maxPolyphony = 24;
  ep.volume.value = -9;
  ep.chain(warm, chorus, tremolo);
  tremolo.connect(channel.input);
  let started = false;
  const startFx = () => {
    if (started) return;
    started = true;
    tremolo.start();
    chorus.start();
  };
  const dispose = ep.dispose.bind(ep);
  return Object.assign(ep, {
    startFx,
    dispose: () => { dispose(); tremolo.dispose(); chorus.dispose(); warm.dispose(); channel.dispose(); return ep; },
  });
}
