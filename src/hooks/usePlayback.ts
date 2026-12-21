import { useState, useRef, useCallback, useEffect } from "react";
import type * as Tone from "tone";
import { getTone, toneLoaded } from "../utils/tone-loader";
import { unlockAudio, audioFullyUnlocked } from "../utils/audio-unlock";
import {
  getCompSampler,
  getMasterBus,
  getLeadChannel,
  getMasterChain,
  getPianoCompChannel,
  getPianoSampler,
  isSamplerReady,
} from "../utils/piano-sampler";
import { durationToBeats, noteOnsets } from "../utils/music";
import { meterBeats } from "../../functions/_shared/abc";
import type { Chord, Note, Lick } from "../types/lick";
import { performLine, wobble, type PlayedNote } from "../audio/feel";
import {
  bassKindFor, compKindFor, createElectricPiano, createSampledBass, type BassKind,
} from "../audio/band-sound";
import { buildComp, type CompHit } from "../audio/comping";
import {
  buildBassLine, buildDrumPattern, defaultGrooveStyle, stepToTransportTime, GROOVE_SWING_SUBDIVISION,
  type BassHit, type DrumHit, type GrooveStyle,
} from "../audio/groove";
import { createDrumKit, createGrooveBass, type DrumKit, type GrooveBass } from "../audio/drum-kit";
import type { BedAudio } from "../audio/bed";

// The comping hand sits a touch behind the beat, like the line it supports (in beats).
const COMP_LAG_BEATS = 0.02;

// Convert beat offset to Tone.js transport time string "bars:quarters:sixteenths"
function beatsToTransportTime(beats: number, beatsPerBar: number): string {
  const bars = Math.floor(beats / beatsPerBar);
  const remaining = beats - bars * beatsPerBar;
  const quarters = Math.floor(remaining);
  const sixteenths = (remaining - quarters) * 4;
  return `${bars}:${quarters}:${sixteenths}`;
}

type Voice = Tone.Sampler | Tone.PolySynth;

/** A tiny external store for the 16th-note playhead, read with useSyncExternalStore. */
export interface StepStore {
  get: () => number;
  subscribe: (listener: () => void) => () => void;
}
function createStepStore(): StepStore & { set: (step: number) => void } {
  let value = -1;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (step) => {
      if (step === value) return;
      value = step;
      listeners.forEach(l => l());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

// Placeholders for "key is down but audio is still unlocking" (one per press,
// so only the press that created it acts when the unlock resolves).
const pendingVoices = new WeakSet<Voice>();
const isPending = (v: Voice | undefined) => v !== undefined && pendingVoices.has(v);

/** A shared-clock start: where the room's loop is, and at what tempo and swing. */
export interface PlaySync {
  /** Beats since beat 0 of the loop right now (negative while the start is still ahead). */
  beats: () => number;
  tempo: number;
  swing: number;
}

// Start this far ahead on the audio clock so the first notes are never late.
const SYNC_LEAD_SECONDS = 0.15;
// Re-seek only past this error; smaller drift is inaudible and a seek is not free.
const SYNC_TOLERANCE_SECONDS = 0.03;
// The AI band is a mastered track. A drummer alone sits up with the app's
// instruments; a full band sits under the live piano.
const BED_DB = { drums: -1.5, band: -7 } as const;
// Each note of a comp chord is struck this long after the one below it (seconds), give or take.
const COMP_ROLL_SECONDS = 0.009;

interface UsePlaybackReturn {
  isPlaying: boolean;
  audioNotice: string | null;
  currentNoteIndex: number;
  /** Beat (0-based, from the top of the lick) under the playhead, or -1. */
  currentBeat: number;
  play: () => void;
  /** Start looping in time with a jam room's shared clock (audio must already be unlocked). */
  playSynced: (sync: PlaySync) => void;
  /** Current signed error in seconds, without seeking. Null when audio isn't playing. */
  measureDrift: (beats: number) => number | null;
  resync: (beats: number) => void;
  pause: () => void;
  stop: () => void;
  /** Press/release a key: sustains while held, like a real keyboard. `owner` keeps a jam peer's keys apart from yours. */
  noteOn: (pitch: string, owner?: string) => void;
  noteOff: (pitch: string, owner?: string) => void;
  tempo: number;
  setTempo: (bpm: number) => void;
  swing: number;
  /** The swing the AI band's drummer plays, in force instead of `swing` while the band is on (null otherwise). */
  bandSwing: number | null;
  setSwing: (amount: number) => void;
  chordsEnabled: boolean;
  setChordsEnabled: (enabled: boolean) => void;
  loopEnabled: boolean;
  setLoopEnabled: (enabled: boolean) => void;
  clickEnabled: boolean;
  setClickEnabled: (enabled: boolean) => void;
  grooveStyle: GrooveStyle;
  setGrooveStyle: (style: GrooveStyle) => void;
  drumsEnabled: boolean;
  setDrumsEnabled: (enabled: boolean) => void;
  bassEnabled: boolean;
  setBassEnabled: (enabled: boolean) => void;
  /** 16th-note step under the playhead (-1 when stopped). */
  steps: StepStore;
}

export function usePlayback(
  notes: Note[],
  originalTempo: number,
  lick?: Pick<Lick, "id" | "swing" | "chords" | "timeSignature" | "genre">,
  /** The AI band's backing track. While it plays, the built-in drums sit out, and for a full band the bass and comp too. */
  bed?: BedAudio | null,
): UsePlaybackReturn {
  const [isPlaying, setIsPlaying] = useState(false);
  const [audioNotice, setAudioNotice] = useState<string | null>(null);
  const [currentNoteIndex, setCurrentNoteIndex] = useState(-1);
  const [currentBeat, setCurrentBeat] = useState(-1);
  const [tempo, setTempoState] = useState(originalTempo);
  const [swing, setSwingState] = useState(lick?.swing ?? 0);
  const [chordsEnabled, setChordsEnabled] = useState(true);
  const [loopEnabled, setLoopState] = useState(false);
  const [clickEnabled, setClickState] = useState(false);
  const defaultStyle = defaultGrooveStyle(lick?.genre ?? "jazz");
  const [grooveStyle, setGrooveStyleState] = useState<GrooveStyle>(defaultStyle);
  const [drumsEnabled, setDrumsState] = useState(true);
  const [bassEnabled, setBassState] = useState(true);
  const [stepStore] = useState(createStepStore);

  const synthRef = useRef<Tone.PolySynth | null>(null);
  const clickSynthRef = useRef<Tone.Synth | null>(null);
  const partRef = useRef<Tone.Part | null>(null);
  const chordPartRef = useRef<Tone.Part | null>(null);
  const drumPartRef = useRef<Tone.Part | null>(null);
  const bassPartRef = useRef<Tone.Part | null>(null);
  const drumKitRef = useRef<DrumKit | null>(null);
  const grooveBassRef = useRef<GrooveBass | null>(null);
  const sampledBassRef = useRef<Map<BassKind, GrooveBass>>(new Map());
  const electricPianoRef = useRef<ReturnType<typeof createElectricPiano> | null>(null);
  /** Which time round the loop this is (the room's pass in a jam room): each pass is played a little differently. */
  const passRef = useRef<{ pass: number; from: number }[]>([{ pass: 0, from: 0 }]);
  /** The pass an event at audio time `time` belongs to (a change takes effect at its own time, not when it is decided). */
  const passAt = useCallback((time: number) => {
    const changes = passRef.current;
    for (let i = changes.length - 1; i >= 0; i--) if (time >= changes[i].from) return changes[i].pass;
    return changes[0].pass;
  }, []);
  /** From audio time `from` on, play pass `pass` (0: from now on, forgetting earlier changes). */
  const setPass = useCallback((pass: number, from = 0) => {
    if (from <= 0) { passRef.current = [{ pass, from: 0 }]; return; }
    // A later change replaces only what was due from its own time on; anything long past is dropped.
    const kept = passRef.current.filter(c => c.from < from);
    let first = 0; // the change in force a few seconds back: nothing earlier is ever asked for
    kept.forEach((c, i) => { if (c.from <= from - 5) first = i; });
    passRef.current = [...kept.slice(first), { pass, from }];
  }, []);
  // Read inside scheduled callbacks so toggling a layer mid-loop is immediate.
  const clickRef = useRef(clickEnabled);
  const chordsRef = useRef(chordsEnabled);
  const drumsRef = useRef(drumsEnabled);
  const bassRef = useRef(bassEnabled);
  const grooveStyleRef = useRef(grooveStyle);
  // The bed is recorded at one tempo, so it only plays while the tempo matches.
  const liveBed = bed && bed.bpm === tempo ? bed : null;
  // The drummer was heard swinging this much: the lick, bass and comp follow it, not the knob.
  const bandSwing = liveBed?.swing ?? null;
  const bedRef = useRef<BedAudio | null>(null);
  const bedPlayerRef = useRef<Tone.Player | null>(null);
  /** True once the bed is actually sounding: the built-in layers play until then. */
  const bedOnRef = useRef(false);
  /** Passes of the form played so far (solo), or the room's beat clock (in a jam room). */
  const bedPassRef = useRef(0);
  const syncBeatsRef = useRef<(() => number) | null>(null);
  /** True while the comp's push over the loop point is ringing (it was actually played here). */
  const seamPushRef = useRef(false);
  const compSynthRef = useRef<Tone.PolySynth | null>(null);
  useEffect(() => {
    bedRef.current = liveBed;
    if (!liveBed) {
      bedOnRef.current = false;
      if (toneLoaded()) bedPlayerRef.current?.stop();
    }
  }, [liveBed]);
  /** The bed (by id) whose audio is sounding. */
  const soundingBedRef = useRef<string | null>(null);
  const swingRef = useRef(swing);
  const liveBedId = liveBed?.id ?? null;
  useEffect(() => {
    swingRef.current = swing;
    if (!toneLoaded()) return;
    // The band's swing takes over at the bar line where its audio starts (see
    // playBed). Until then the swing in force stays: the knob's, or that of a
    // take still sounding that this one is about to replace.
    const sounding = bedOnRef.current ? soundingBedRef.current : null;
    if (sounding !== null && liveBedId !== null && sounding !== liveBedId) return;
    getTone().getTransport().swing = sounding !== null && bandSwing !== null ? bandSwing : swing;
  }, [bandSwing, liveBedId, swing]);
  /** True while a full AI band is sounding: the app's bass and comp sit out. Drums-only beds leave them in. */
  const bandCovers = useCallback(() => bedOnRef.current && bedRef.current?.kind !== "drums", []);
  // Which instrument each held key went to, so the release reaches the same one
  // even if the sampler finishes loading while the key is down.
  const heldRef = useRef<Map<string, Voice>>(new Map());

  // Reset tempo/swing per lick (not per value), so a practice tempo set on one
  // lick never leaks into the next lick that happens to share its tempo.
  const lickKey = `${lick?.id ?? ""}|${originalTempo}|${lick?.swing ?? 0}|${defaultStyle}`;
  const [trackedLickKey, setTrackedLickKey] = useState(lickKey);
  if (trackedLickKey !== lickKey) {
    setTrackedLickKey(lickKey);
    setTempoState(originalTempo);
    setSwingState(lick?.swing ?? 0);
    setGrooveStyleState(defaultStyle);
    if (trackedLickKey.split("|")[0] !== (lick?.id ?? "")) {
      setIsPlaying(false);
      setCurrentNoteIndex(-1);
      setCurrentBeat(-1);
    }
  }
  useEffect(() => { grooveStyleRef.current = grooveStyle; }, [grooveStyle]);

  const getSynth = useCallback(() => {
    if (!synthRef.current) {
      const T = getTone();
      synthRef.current = new T.PolySynth(T.Synth, {
        oscillator: { type: "triangle" },
        envelope: { attack: 0.005, decay: 0.3, sustain: 0.2, release: 0.8 },
      }).connect(getLeadChannel());
      // The triangle synth is louder than the sampled piano; trim it so the
      // fallback->sampler switch mid-session isn't a jarring volume drop.
      synthRef.current.volume.value = -12;
    }
    return synthRef.current;
  }, []);

  // The comp's stand-in while the piano samples load: its own synth, so a chord
  // ending never lets go of a key the player is holding on the same pitch.
  const getCompSynth = useCallback(() => {
    if (!compSynthRef.current) {
      const T = getTone();
      compSynthRef.current = new T.PolySynth(T.Synth, {
        oscillator: { type: "triangle" },
        envelope: { attack: 0.005, decay: 0.3, sustain: 0.2, release: 0.25 },
      }).connect(getPianoCompChannel());
      compSynthRef.current.volume.value = -12;
    }
    return compSynthRef.current;
  }, []);

  const getClickSynth = useCallback(() => {
    if (!clickSynthRef.current) {
      const T = getTone();
      clickSynthRef.current = new T.Synth({
        oscillator: { type: "sine" },
        envelope: { attack: 0.001, decay: 0.05, sustain: 0, release: 0.02 },
      }).connect(getMasterChain());
      clickSynthRef.current.volume.value = -14;
    }
    return clickSynthRef.current;
  }, []);

  // The piano sampler once its samples have loaded, otherwise the triangle synth.
  const melodyVoice = useCallback((): Voice => (isSamplerReady() ? getPianoSampler() : getSynth()), [getSynth]);

  const triggerMelody = useCallback(
    (pitch: string | string[], duration: Tone.Unit.Time, time?: number, velocity?: number, shape?: { attack: number; release: number }) => {
      if (shape && isSamplerReady()) {
        // The sampler reads its fade-in and fade-out when a note starts, so each
        // note can have its own: a ghost note speaks softly, a staccato one stops dead.
        const piano = getPianoSampler();
        const { attack, release } = piano;
        piano.attack = shape.attack;
        piano.release = shape.release;
        piano.triggerAttackRelease(pitch, duration, time, velocity);
        piano.attack = attack;
        piano.release = release;
        return;
      }
      melodyVoice().triggerAttackRelease(pitch, duration, time, velocity);
    },
    [melodyVoice],
  );

  const noteOn = useCallback((pitch: string, owner?: string) => {
    const key = owner ? `${owner}|${pitch}` : pitch;
    const attack = () => {
      const voice = melodyVoice();
      const prev = heldRef.current.get(key);
      heldRef.current.delete(key);
      // Someone else (you or a jam peer) already holds this pitch on this
      // instrument: share the sounding note, so one release ends it for both.
      const sounding = [...heldRef.current].some(([other, v]) => v === voice && (other === pitch || other.endsWith(`|${pitch}`)));
      if (!sounding) {
        if (prev && !isPending(prev)) prev.triggerRelease(pitch);
        voice.triggerAttack(pitch, undefined, owner ? 0.7 : 0.75);
      }
      heldRef.current.set(key, voice);
    };
    if (audioFullyUnlocked()) {
      if (!owner) setAudioNotice(null);
      attack();
      return;
    }
    // A peer's key is not a gesture here, so it cannot unlock audio.
    if (owner) return;
    // First touch: the unlock is async. Mark the key held now; if it's already
    // been released by the time audio is ready, play a short tap instead.
    const pending = {} as Voice;
    pendingVoices.add(pending);
    heldRef.current.set(pitch, pending);
    void unlockAudio().then((unlocked) => {
      if (unlocked) setAudioNotice(null);
      else setAudioNotice("Tap the key again to enable audio.");
      if (!unlocked) return;
      const current = heldRef.current.get(pitch);
      if (current === pending) attack();
      else if (current === undefined) triggerMelody(pitch, "8n");
      // else: a later press of the same key owns it now.
    }).catch(() => {
      if (heldRef.current.get(pitch) === pending) heldRef.current.delete(pitch);
      setAudioNotice("Audio couldn't start. Tap the key again to retry.");
    });
  }, [melodyVoice, triggerMelody]);

  const noteOff = useCallback((pitch: string, owner?: string) => {
    const key = owner ? `${owner}|${pitch}` : pitch;
    const voice = heldRef.current.get(key);
    heldRef.current.delete(key);
    if (!voice || isPending(voice)) return;
    // A release stops every sounding copy of that pitch on the instrument, so
    // wait for the last player holding it (you or a jam peer) to let go.
    for (const [other, otherVoice] of heldRef.current) {
      if (otherVoice === voice && (other === pitch || other.endsWith(`|${pitch}`))) return;
    }
    voice.triggerRelease(pitch);
  }, []);

  // Latest inputs for the scheduling helpers, so a live edit or groove change can
  // rebuild one layer mid-loop without restarting the transport.
  const notesRef = useRef(notes);
  const lickRef = useRef(lick);
  useEffect(() => {
    notesRef.current = notes;
    lickRef.current = lick;
  });

  // Stop the transport and drop every scheduled layer (no React state).
  const teardown = useCallback(() => {
    stepStore.set(-1);
    if (!toneLoaded()) return;
    const transport = getTone().getTransport();
    transport.stop();
    transport.cancel();
    // Drop UI callbacks already queued for the next frames, or a late one
    // re-lights the playhead after it was cleared below.
    getTone().getDraw().cancel(0);
    transport.loop = false;
    bedPlayerRef.current?.stop();
    bedOnRef.current = false;
    // No trim queued by this run carries into the next.
    for (const voice of sampledBassRef.current.values()) voice.setTrim?.(0, getTone().now());
    for (const ref of [partRef, chordPartRef, drumPartRef, bassPartRef]) {
      ref.current?.dispose();
      ref.current = null;
    }
  }, [stepStore]);

  const stop = useCallback(() => {
    teardown();
    setIsPlaying(false);
    setCurrentNoteIndex(-1);
    setCurrentBeat(-1);
  }, [teardown]);

  /** Beats per bar, the melody's beat length and the whole-bar loop length. */
  const form = useCallback(() => {
    const beatsPerBar = meterBeats(lickRef.current?.timeSignature ?? "4/4") ?? 4;
    const totalBeats = notesRef.current.reduce((s, n) => s + durationToBeats(n.duration), 0);
    // Loop on whole bars so the form (and the groove) stays square.
    const loopBeats = Math.max(beatsPerBar, Math.ceil(totalBeats / beatsPerBar) * beatsPerBar);
    return { beatsPerBar, totalBeats, loopBeats };
  }, []);

  const scheduleMelody = useCallback(() => {
    partRef.current?.dispose();
    const Tone = getTone();
    const transport = Tone.getTransport();
    const { beatsPerBar } = form();
    // How the line is played: timing against the beat, dynamics, length and release, a little different each pass.
    const notes = notesRef.current;
    const genre = lickRef.current?.genre ?? "jazz";
    const grid = GROOVE_SWING_SUBDIVISION[grooveStyleRef.current];
    let performed: { pass: number; played: (PlayedNote | null)[] } | null = null;
    const playedFor = (pass: number) => {
      if (performed?.pass !== pass) performed = { pass, played: performLine(notes, genre, grid, pass) };
      return performed.played;
    };

    // Note times come from the duration sequence, as transport positions, so the
    // transport's swing and tempo apply to them.
    const partEvents = noteOnsets(notesRef.current).map((onsetBeats, index) => (
      { time: beatsToTransportTime(onsetBeats, beatsPerBar), note: notesRef.current[index], index }
    ));

    const part = new Tone.Part((time, event: { note: Note; index: number }) => {
      const { note, index } = event;
      Tone.getDraw().schedule(() => { setCurrentNoteIndex(index); }, time);
      const how = playedFor(passAt(time))[index];
      if (!how) return; // a rest moves the highlight and makes no sound
      // Read the live bpm so a tempo change mid-loop keeps everything in proportion.
      const beat = 60 / transport.bpm.value;
      triggerMelody(note.pitch, Math.max(0.03, how.soundBeats * beat), time + how.lagBeats * beat, how.velocity, how);
    }, partEvents);

    part.start(0);
    partRef.current = part;
  }, [form, triggerMelody, passAt]);

  /** The comp's chords for this lick, groove and line: the hand lays out under a running line. */
  const compHits = useCallback((chords: Chord[]) => {
    const { beatsPerBar, loopBeats } = form();
    const lineSteps = noteOnsets(notesRef.current)
      .filter((_, i) => notesRef.current[i].pitch !== "rest")
      .map(beats => Math.round(beats * 4));
    return buildComp(grooveStyleRef.current, chords, loopBeats / beatsPerBar, beatsPerBar, lineSteps);
  }, [form]);

  // --- Comp: rootless voicings that lead into each other, in the groove's rhythm ---
  const scheduleComp = useCallback(() => {
    chordPartRef.current?.dispose();
    chordPartRef.current = null;
    const chords = lickRef.current?.chords;
    if (!chords || chords.length === 0) return;
    const Tone = getTone();
    const transport = Tone.getTransport();
    const { beatsPerBar } = form();
    const genre = lickRef.current?.genre ?? "jazz";
    let ep: ReturnType<typeof createElectricPiano> | null = null;
    if (compKindFor(genre) === "electric-piano") {
      if (!electricPianoRef.current) electricPianoRef.current = createElectricPiano(Tone, getMasterChain());
      ep = electricPianoRef.current;
      ep.startFx();
    }
    const chordPart = new Tone.Part(
      (time, hit: CompHit) => {
        // The top-of-form chord is not struck again if this window just played the
        // push into it. The note of that push is spent at the loop point either way.
        const muted = !chordsRef.current || bandCovers();
        const ringing = seamPushRef.current;
        if (hit.step < 2) seamPushRef.current = false;
        if (hit.seamPush) seamPushRef.current = !muted;
        if (muted || (hit.tied && ringing)) return;
        const beat = 60 / transport.bpm.value;
        // Its own instrument, so a chord ending never lets go of a melody note or a held key on the same pitch.
        const voice = ep ?? (isSamplerReady() ? getCompSampler() : getCompSynth());
        // Softer than written, never the same twice: a pianist's hand, not a sequencer's.
        const pass = passAt(time);
        // Now and then a pass leaves out one of the hits that only fill: the hand is listening, not looping.
        if (hit.optional && wobble(hit.step, 29 + pass * 7) > 0.35) return;
        const velocity = Math.min(1, Math.max(0.08, hit.velocity * 0.85 * (1 + 0.14 * wobble(hit.step, 11 + pass * 7))));
        const length = Math.max(0.08, beat * (hit.lengthSteps / 4) * (0.82 + 0.13 * (wobble(hit.step, 13 + pass * 7) + 1) / 2));
        // Rolled from the bottom up, a few milliseconds a note.
        const roll = COMP_ROLL_SECONDS * (1 + 0.6 * wobble(hit.step, 17 + pass * 7));
        hit.pitches.forEach((pitch, i) => {
          voice.triggerAttackRelease(pitch, length - i * roll, time + COMP_LAG_BEATS * beat + i * roll, velocity * (i === hit.pitches.length - 1 ? 1 : 0.9));
        });
      },
      compHits(chords).map(h => ({ ...h, time: stepToTransportTime(h.step, beatsPerBar) })),
    );
    chordPart.start(0);
    chordPartRef.current = chordPart;
  }, [form, getCompSynth, bandCovers, passAt, compHits]);

  // --- Groove: synthesized drums + a bass line that follows the changes ---
  const scheduleGroove = useCallback(() => {
    drumPartRef.current?.dispose();
    bassPartRef.current?.dispose();
    drumPartRef.current = null;
    bassPartRef.current = null;
    const Tone = getTone();
    const transport = Tone.getTransport();
    const { beatsPerBar, loopBeats } = form();
    const bars = loopBeats / beatsPerBar;
    const style = grooveStyleRef.current;
    // Neo-soul pockets swing the 16ths; soul backbeats and jazz swing the 8ths.
    transport.swingSubdivision = GROOVE_SWING_SUBDIVISION[style];

    if (!drumKitRef.current) drumKitRef.current = createDrumKit(Tone, getMasterChain());
    if (!grooveBassRef.current) grooveBassRef.current = createGrooveBass(Tone, getMasterChain());
    const kit = drumKitRef.current;
    // A sampled upright or electric bass for the genre; the synth bass stands in while its samples load.
    const bassKind = bassKindFor(lickRef.current?.genre ?? "jazz");
    let bassVoice = sampledBassRef.current.get(bassKind);
    if (!bassVoice) {
      bassVoice = createSampledBass(Tone, getMasterChain(), bassKind, grooveBassRef.current);
      sampledBassRef.current.set(bassKind, bassVoice);
    }
    const bass = bassVoice;
    const chords = lickRef.current?.chords ?? [];

    const drumPart = new Tone.Part(
      (time, hit: DrumHit) => {
        if (drumsRef.current && !bedOnRef.current) kit.trigger(hit.voice, time, hit.velocity);
      },
      buildDrumPattern(style, bars, beatsPerBar).map(h => ({ ...h, time: stepToTransportTime(h.step, beatsPerBar) })),
    );
    drumPart.start(0);
    drumPartRef.current = drumPart;

    const bassPart = new Tone.Part(
      (time, hit: BassHit) => {
        if (!bassRef.current || bandCovers()) return;
        // A hair short of the slot so repeated roots re-articulate.
        const secs = Math.max(0.05, (60 / transport.bpm.value) * (hit.lengthSteps / 4) * 0.92);
        // The electric bass is set against an AI drummer's kick; the app's lighter kit
        // would be buried under it, so it sits 3 dB lower over that kit.
        bass.setTrim?.(bassKind === "electric" && drumsRef.current && !bedOnRef.current ? -3 : 0, time);
        bass.trigger(hit.pitch, secs, time, hit.velocity * (1 + 0.08 * wobble(hit.step, 23 + passAt(time) * 7)));
      },
      // Built against the chords the piano plays, so no approach note rubs against one it is holding.
      buildBassLine(style, chords, bars, beatsPerBar, compHits(chords))
        .map(h => ({ ...h, time: stepToTransportTime(h.step, beatsPerBar) })),
    );
    bassPart.start(0);
    bassPartRef.current = bassPart;
  }, [form, bandCovers, passAt, compHits]);

  // --- AI band: one pass of the form from the bed, picking up `pos` seconds in ---
  // Each pass of the loop plays the next stretch of the recording, so a long
  // bed does not repeat its first bars forever.
  const playBed = useCallback((time: number, pass: number, pos = 0) => {
    const bed = bedRef.current;
    if (!bed) return;
    const Tone = getTone();
    const { beatsPerBar, loopBeats } = form();
    // Positions in the recording, which runs at bed.bpm / bed.rate; the player's speed makes up the difference.
    const formSeconds = (loopBeats * 60 * bed.rate) / bed.bpm;
    const into = pos * bed.rate;
    const stretches = Math.max(1, Math.floor(bed.bars / (loopBeats / beatsPerBar)));
    let player = bedPlayerRef.current;
    if (!player || player.buffer.get() !== bed.buffer || player.playbackRate !== bed.rate) {
      player?.dispose();
      // The recording brings its own room: it joins the app's instruments on the master bus, after their reverb.
      player = new Tone.Player(bed.buffer).connect(getMasterBus());
      player.volume.value = BED_DB[bed.kind];
      // A take that came back slightly off-tempo is brought onto the room's tempo.
      player.playbackRate = bed.rate;
      player.fadeIn = 0.005;
      player.fadeOut = 0.04;
      bedPlayerRef.current = player;
    }
    // Which stretches the loop takes turns through, from the bed's shared description
    // alone, so every player in a room picks the same one for the same pass: those
    // inside the take's bars, skipping any that hold a quiet bar (a sparse intro, a
    // break, the ending) unless that leaves none.
    const barSeconds = (240 * bed.rate) / bed.bpm;
    const fit = Array.from({ length: stretches }, (_, k) => k).filter(k => (k + 1) * formSeconds <= bed.bars * barSeconds + 1e-6);
    const quiet = bed.quiet ?? [];
    const full = fit.filter(k => !quiet.some(b => b * barSeconds < (k + 1) * formSeconds - 1e-6 && (b + 1) * barSeconds > k * formSeconds + 1e-6));
    const loop = full.length > 0 ? full : fit;
    if (loop.length === 0) {
      // The form has outgrown the take (a room edit): the built-in band plays this pass.
      bedOnRef.current = false;
      return;
    }
    const stretch = loop[((pass % loop.length) + loop.length) % loop.length];
    const from = bed.offset + stretch * formSeconds + into;
    // A bed that claims more bars than this player's copy of its audio holds (it is
    // described by another player) cannot play this pass: the built-in band plays it.
    if (bed.offset + (stretch + 1) * formSeconds > bed.buffer.duration + 0.01 || from >= bed.buffer.duration - 0.05) {
      bedOnRef.current = false;
      return;
    }
    try {
      player.start(time, from, Math.max(0.05, formSeconds - into));
      bedOnRef.current = true;
      soundingBedRef.current = bed.id;
      // From here the lick, bass and comp swing as this drummer does (or by the knob, if it could not be measured).
      Tone.getTransport().swing = bed.swing ?? swingRef.current;
    } catch (err) {
      // Never let the band take the rest of this tick's notes down with it.
      console.warn("[band] could not start this pass:", err);
    }
  }, [form]);

  /** Resume a paused transport; the band picks its pass back up where it stopped. */
  const resume = useCallback(() => {
    const transport = getTone().getTransport();
    const { loopBeats } = form();
    playBed(getTone().now(), bedPassRef.current - 1, transport.seconds % ((loopBeats * 60) / transport.bpm.value));
    transport.start();
    setIsPlaying(true);
  }, [form, playBed]);

  const start = useCallback(async (sync?: PlaySync) => {
    try {
      if (!(await unlockAudio())) {
        setAudioNotice("Tap Play again to enable audio.");
        return;
      }
    } catch {
      setAudioNotice("Audio couldn't start. Tap Play again to retry.");
      return;
    }
    setAudioNotice(null);
    // Keep the transport position and scheduled parts when resuming a pause.
    const existingTransport = getTone().getTransport();
    if (!sync && partRef.current && existingTransport.state === "paused") {
      resume();
      return;
    }
    stop();

    const Tone = getTone();
    const transport = Tone.getTransport();
    const { beatsPerBar, totalBeats, loopBeats } = form();

    const bpm = sync?.tempo ?? tempo;
    transport.timeSignature = beatsPerBar;
    transport.bpm.value = bpm;
    transport.swing = bedRef.current?.swing ?? sync?.swing ?? swing;

    // Top of every pass: the band plays its next stretch. Scheduled before the
    // parts so it is on before the pass's first drum hit is decided. In a room the pass
    // comes from the shared clock, so every player hears the same bars.
    syncBeatsRef.current = sync?.beats ?? null;
    bedPassRef.current = 0;
    setPass(0); // in a room, set below from the same clock reading the start uses
    seamPushRef.current = false;
    transport.schedule((time) => {
      const beats = syncBeatsRef.current;
      // The callback runs a moment before the bar line, hence the one-beat margin.
      const pass = beats ? Math.floor((beats() + 1) / loopBeats) : bedPassRef.current++;
      setPass(pass, time);
      playBed(time, pass);
    }, 0);
    scheduleMelody();
    scheduleComp();
    scheduleGroove();

    // --- Beat pulse (drives the display LEDs) + optional click ---
    transport.scheduleRepeat((time) => {
      const beat = Math.round(transport.getTicksAtTime(time) / transport.PPQ) % loopBeats;
      if (clickRef.current) {
        getClickSynth().triggerAttackRelease(beat % beatsPerBar === 0 ? "G6" : "C6", 0.03, time, 0.6);
      }
      Tone.getDraw().schedule(() => { setCurrentBeat(beat); }, time);
    }, "4n", 0);

    // --- 16th-note playhead for the step sequencer (outside React state, so
    // only the sequencer re-renders at this rate) ---
    const loopSteps = loopBeats * 4;
    transport.scheduleRepeat((time) => {
      // Floor, not round: the callback time is already swung late, so rounding
      // would light the next pad on heavily swung off-beats.
      const step = Math.floor(transport.getTicksAtTime(time) / (transport.PPQ / 4) + 1e-3) % loopSteps;
      Tone.getDraw().schedule(() => stepStore.set(step), time);
    }, "16n", 0);

    transport.setLoopPoints(0, beatsToTransportTime(loopBeats, beatsPerBar));
    transport.loop = sync ? true : loopEnabled;

    // Stop after the form (never reached while looping; turning the loop off
    // mid-play lets the transport run on into this).
    if (!sync && notesRef.current.length > 0) {
      const endTime = beatsToTransportTime(Math.max(totalBeats, loopBeats) + 1, beatsPerBar);
      transport.scheduleOnce((time) => {
        Tone.getDraw().schedule(() => {
          setIsPlaying(false);
          setCurrentNoteIndex(-1);
          setCurrentBeat(-1);
          stepStore.set(-1);
        }, time);
        transport.stop(time);
      }, endTime);
    }

    if (sync) {
      // Land on the room's beat: where the loop will be once the lead has passed.
      const at = Tone.getContext().currentTime + SYNC_LEAD_SECONDS;
      const elapsed = (sync.beats() * 60) / bpm + SYNC_LEAD_SECONDS;
      // Tone dispatches whole ticks, but keeps fractional start offsets in
      // getTicksAtTime. A fraction below a step makes the playhead floor to
      // the previous pad until the loop wraps. Align to the room's next tick.
      const tickSeconds = 60 / (bpm * transport.PPQ);
      const ticks = Math.max(0, Math.ceil(elapsed / tickSeconds));
      const loopTicks = loopBeats * transport.PPQ;
      const pass = Math.floor(ticks / loopTicks);
      const offset = ticks % loopTicks;
      const startAt = at + (ticks * tickSeconds - elapsed);
      setPass(pass);
      transport.start(startAt, `${offset}i`);
      // Only tick zero runs the top-of-pass callback. Even a few ticks
      // late, start the recording here or the entire first pass is silent.
      if (offset > 0) playBed(startAt, pass, offset * tickSeconds);
    } else {
      transport.start();
    }
    setIsPlaying(true);
  }, [tempo, swing, loopEnabled, form, scheduleMelody, scheduleComp, scheduleGroove, playBed, resume, getClickSynth, stop, stepStore, setPass]);

  const play = useCallback(() => { void start(); }, [start]);
  const playSynced = useCallback((sync: PlaySync) => { void start(sync); }, [start]);

  const syncPosition = useCallback((beats: number) => {
    if (!toneLoaded() || !partRef.current || beats < 0) return null;
    const Tone = getTone();
    const transport = Tone.getTransport();
    if (transport.state !== "started") return null;
    const ctx = Tone.getContext();
    if (ctx.state !== "running") return null;
    // Compare in ticks (musical position): elapsed seconds stop matching beats
    // as soon as the tempo has changed mid-loop.
    const loopTicks = form().loopBeats * transport.PPQ;
    const secondsPerTick = 60 / (transport.bpm.value * transport.PPQ);
    const expected = (beats * transport.PPQ) % loopTicks;
    let ahead = (transport.getTicksAtTime(ctx.currentTime) % loopTicks) - expected;
    if (ahead > loopTicks / 2) ahead -= loopTicks;
    if (ahead < -loopTicks / 2) ahead += loopTicks;
    return { drift: ahead * secondsPerTick, transport, ctx, expected, secondsPerTick, loopTicks };
  }, [form]);

  const measureDrift = useCallback((beats: number) => syncPosition(beats)?.drift ?? null, [syncPosition]);

  const resync = useCallback((beats: number) => {
    const position = syncPosition(beats);
    if (!position) return;
    const { drift, transport, ctx, expected, secondsPerTick, loopTicks } = position;
    // transport.ticks is the position at Tone's (look-ahead) now.
    if (Math.abs(drift) > SYNC_TOLERANCE_SECONDS) {
      transport.ticks = Math.round(expected + ctx.lookAhead / secondsPerTick) % loopTicks;
      // A seek across the bar line skips the top-of-pass callback: take the room's pass from where it lands.
      // ...from the moment the seek takes effect; notes already queued before it keep the old pass.
      const at = ctx.currentTime + ctx.lookAhead;
      const pass = Math.floor((beats + ctx.lookAhead * transport.bpm.value / 60) / form().loopBeats);
      setPass(pass, at);
      // The bed is an unsynced Tone.Player: move it with the transport, or its drums stay off the corrected beat until the next pass.
      if (bedOnRef.current && bedRef.current) playBed(at, pass, transport.ticks * secondsPerTick);
    }
  }, [form, setPass, syncPosition, playBed]);

  // A different lick (e.g. today's lick arriving while the fallback plays)
  // never plays inside the previous lick's form, tempo or groove.
  const lickId = lick?.id;
  // (The UI state resets during render with the tempo, below the lick key.)
  useEffect(() => {
    if (partRef.current) teardown();
  }, [lickId, teardown]);

  // Live edits: rebuild the melody (and the comp that snaps to it, and the bass
  // that keeps clear of the comp) in place so the next pass of the loop plays
  // exactly what the sequencer and staff show.
  useEffect(() => {
    if (!toneLoaded() || !partRef.current) return;
    scheduleMelody();
    scheduleComp();
    if (drumPartRef.current) scheduleGroove();
  }, [notes, scheduleMelody, scheduleComp, scheduleGroove]);

  const pause = useCallback(() => {
    if (!toneLoaded()) return;
    const transport = getTone().getTransport();
    if (isPlaying) {
      transport.pause();
      bedPlayerRef.current?.stop();
      setIsPlaying(false);
    } else {
      resume();
    }
  }, [isPlaying, resume]);

  const setTempo = useCallback((bpm: number) => {
    setTempoState(bpm);
    if (toneLoaded()) getTone().getTransport().bpm.value = bpm;
  }, []);

  const setSwing = useCallback((amount: number) => {
    setSwingState(amount); // the effect above applies it, unless a band's drummer is setting the swing
  }, []);

  const setLoopEnabled = useCallback((enabled: boolean) => {
    setLoopState(enabled);
    if (toneLoaded()) getTone().getTransport().loop = enabled;
  }, []);

  const setClickEnabled = useCallback((enabled: boolean) => {
    clickRef.current = enabled;
    setClickState(enabled);
  }, []);

  const setChordsEnabledLive = useCallback((enabled: boolean) => {
    chordsRef.current = enabled;
    setChordsEnabled(enabled);
  }, []);

  const setDrumsEnabled = useCallback((enabled: boolean) => {
    drumsRef.current = enabled;
    setDrumsState(enabled);
  }, []);

  const setBassEnabled = useCallback((enabled: boolean) => {
    bassRef.current = enabled;
    setBassState(enabled);
  }, []);

  // Switching the groove mid-loop swaps the pattern (and the swing grid) in place.
  const setGrooveStyle = useCallback((style: GrooveStyle) => {
    grooveStyleRef.current = style;
    setGrooveStyleState(style);
    if (toneLoaded() && drumPartRef.current) {
      scheduleGroove();
      // The line's feel and the comp's rhythm follow the groove too.
      scheduleMelody();
      scheduleComp();
    }
  }, [scheduleGroove, scheduleMelody, scheduleComp]);

  // Release anything still held if the tab loses focus (keyup never arrives).
  useEffect(() => {
    const releaseAll = () => {
      // Only this player's keys: a jam peer's key is released by their own note-off.
      for (const key of [...heldRef.current.keys()]) {
        if (!key.includes("|")) noteOff(key);
      }
    };
    window.addEventListener("blur", releaseAll);
    return () => window.removeEventListener("blur", releaseAll);
  }, [noteOff]);

  useEffect(() => {
    const sampledBass = sampledBassRef.current;
    return () => {
      stop();
      synthRef.current?.dispose();
      synthRef.current = null;
      compSynthRef.current?.dispose();
      compSynthRef.current = null;
      clickSynthRef.current?.dispose();
      clickSynthRef.current = null;
      drumKitRef.current?.dispose();
      drumKitRef.current = null;
      grooveBassRef.current?.dispose();
      grooveBassRef.current = null;
      for (const b of sampledBass.values()) b.dispose();
      sampledBass.clear();
      electricPianoRef.current?.dispose();
      electricPianoRef.current = null;
      bedPlayerRef.current?.dispose();
      bedPlayerRef.current = null;
    };
  }, [stop]);

  return {
    isPlaying, audioNotice, currentNoteIndex, currentBeat, play, playSynced, measureDrift, resync, pause, stop, noteOn, noteOff,
    tempo, setTempo, swing, bandSwing, setSwing, chordsEnabled, setChordsEnabled: setChordsEnabledLive,
    loopEnabled, setLoopEnabled, clickEnabled, setClickEnabled,
    grooveStyle, setGrooveStyle, drumsEnabled, setDrumsEnabled, bassEnabled, setBassEnabled,
    steps: stepStore,
  };
}
