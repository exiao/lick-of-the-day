// Shared piano audio infrastructure: a self-hosted Salamander Grand sampler plus
// the master chain. The app's instruments share one small room, and that room
// and the AI band meet on a gently compressed bus, so they sound like one band
// in one place instead of a dry app on top of a recording.
//
// Everything here is a lazily-created app-level singleton. Nodes are created on
// the first user gesture (after the AudioContext is running) and live for the
// page lifetime — they are deliberately NOT disposed on component unmount, since
// they are shared infrastructure and re-creating the sampler would re-download
// ~1.9 MB of samples.

import type * as Tone from "tone";
import { getTone } from "./tone-loader";
import { createCompChannel, createLeadChannel } from "../audio/band-sound";

// Salamander subset: one sample every 3 semitones (C, D#, F#, A) across the
// piano range. Tone.Sampler pitch-shifts the nearest sample to fill the gaps.
// Files are self-hosted under public/samples/salamander/ (see PR notes for size).
const SAMPLE_BASE_URL = "/samples/salamander/";
const SAMPLE_URLS: Record<string, string> = {
  C1: "C1.mp3",  "D#1": "Ds1.mp3", "F#1": "Fs1.mp3", A1: "A1.mp3",
  C2: "C2.mp3",  "D#2": "Ds2.mp3", "F#2": "Fs2.mp3", A2: "A2.mp3",
  C3: "C3.mp3",  "D#3": "Ds3.mp3", "F#3": "Fs3.mp3", A3: "A3.mp3",
  C4: "C4.mp3",  "D#4": "Ds4.mp3", "F#4": "Fs4.mp3", A4: "A4.mp3",
  C5: "C5.mp3",  "D#5": "Ds5.mp3", "F#5": "Fs5.mp3", A5: "A5.mp3",
  C6: "C6.mp3",  "D#6": "Ds6.mp3", "F#6": "Fs6.mp3", A6: "A6.mp3",
  C7: "C7.mp3",  "D#7": "Ds7.mp3", "F#7": "Fs7.mp3", A7: "A7.mp3",
};

let masterInput: Tone.Reverb | null = null;
let masterBus: Tone.Compressor | null = null;
let sampler: Tone.Sampler | null = null;
// A second piano on the same samples for the comping hand. Releasing a note on a
// Tone.Sampler lets go of every sounding copy of that pitch, so with one piano a
// comp chord ending would cut off a melody note or a held key on the same pitch.
let compSampler: Tone.Sampler | null = null;
let pianoCompChannel: Tone.InputNode | null = null;
let leadChannel: Tone.InputNode | null = null;
let samplerLoaded = false;
let samplerConnected = false;

/**
 * The bus everything ends on: light compression that glues the parts together,
 * a little tape-style warmth, then a brickwall limiter at -1 dB. The AI band's
 * recording joins here (it brings its own room). Created once, lazily.
 */
export function getMasterBus(): Tone.Compressor {
  if (!masterBus) {
    const Tone = getTone();
    const limiter = new Tone.Limiter(-1).toDestination();
    const warmth = new Tone.Chebyshev({ order: 2, wet: 0.06 });
    const glue = new Tone.Compressor({ threshold: -20, ratio: 2, attack: 0.03, release: 0.25, knee: 10 });
    glue.chain(warmth, limiter);
    masterBus = glue;
  }
  return masterBus;
}

/**
 * Where the app's instruments connect: one short room (so the piano, bass and
 * comp sit in the same space as the band's drums), then the master bus.
 */
export function getMasterChain(): Tone.Reverb {
  if (!masterInput) {
    const Tone = getTone();
    const reverb = new Tone.Reverb({ decay: 0.8, preDelay: 0.012, wet: 0.2 });
    reverb.connect(getMasterBus());
    masterInput = reverb;
  }
  return masterInput;
}

/**
 * The piano sampler, connected to the master chain. First call kicks off the
 * sample download; the returned sampler is playable immediately but silent until
 * loaded (callers should fall back to a synth via isSamplerReady() meanwhile).
 * The `release` is generous so notes ring like a real piano.
 */
export function getPianoSampler(): Tone.Sampler {
  if (!sampler) {
    const Tone = getTone();
    const lead = sampler = new Tone.Sampler({ release: 1.2 });
    const comp = compSampler = new Tone.Sampler({ attack: 0.004, release: 0.25 });
    // The samples are downloaded and decoded once and shared by both pianos.
    const buffers = new Tone.ToneAudioBuffers({
      urls: SAMPLE_URLS,
      baseUrl: SAMPLE_BASE_URL,
      onload: () => {
        for (const note of Object.keys(SAMPLE_URLS)) {
          lead.add(note as Tone.Unit.Note, buffers.get(note));
          comp.add(note as Tone.Unit.Note, buffers.get(note));
        }
        samplerLoaded = true;
      },
      // If any sample fails to fetch (bad deploy, 404, offline), onload never
      // fires and playback silently stays on the synth fallback forever. Surface
      // it so a broken samples deploy is diagnosable instead of an invisible
      // "why does it still sound synthy".
      onerror: (err: Error) => {
        console.warn("[piano-sampler] sample load failed; staying on synth fallback:", err);
      },
    });
  }
  // Defer building the master chain (which creates a Tone.Reverb that renders
  // its impulse response through an OfflineAudioContext) until the AudioContext
  // is actually running. Doing this on mount, before a user gesture, can hang
  // or fail on iOS/Safari. Playback paths call unlockAudio() first, so by the
  // time a note is triggered the context is running and this connect fires.
  if (!samplerConnected && getTone().getContext().state === "running") {
    sampler.connect(getLeadChannel());
    compSampler?.connect(getPianoCompChannel());
    samplerConnected = true;
  }
  return sampler;
}

/** The lead's channel, shared by the sampled piano and its synth stand-in. */
export function getLeadChannel(): Tone.InputNode {
  if (!leadChannel) leadChannel = createLeadChannel(getTone(), getMasterChain());
  return leadChannel;
}

/** The comping piano's channel (panned, quieter, darker), shared by the sampled piano and its synth stand-in. */
export function getPianoCompChannel(): Tone.InputNode {
  if (!pianoCompChannel) pianoCompChannel = createCompChannel(getTone(), getMasterChain(), "piano").input;
  return pianoCompChannel;
}

/** The comping hand's piano (same samples, its own notes). Ready when isSamplerReady(). */
export function getCompSampler(): Tone.Sampler {
  getPianoSampler();
  return compSampler!;
}

/** Whether the sampler has finished loading its samples and will produce sound. */
export function isSamplerReady(): boolean {
  return samplerLoaded;
}

/**
 * Begin loading the piano samples ahead of first playback (idempotent). Call
 * after Tone.js has loaded; it does not create the master chain until audio runs.
 */
export function preloadPianoSampler(): void {
  getPianoSampler();
}
