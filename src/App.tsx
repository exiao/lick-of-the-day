import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type PointerEvent } from "react";
import { useLick } from "./hooks/useLick";
import { usePlayback } from "./hooks/usePlayback";
import { usePracticeMode } from "./hooks/usePracticeMode";
import { useMediaQuery } from "./hooks/useMediaQuery";
import { loadTone } from "./utils/tone-loader";
import { preloadPianoSampler } from "./utils/piano-sampler";
import { computePianoRange, noteOnsets, pitchToMidiOrNull } from "./utils/music";
import { meterBeats } from "../functions/_shared/abc";
import { chordAtBeat, chordPitchClasses } from "./utils/chords";
import { CURATED_LICKS, type CuratedLick } from "./utils/curated-licks";
import { SOUL_LICKS } from "./utils/soul-licks";
import type { Lick, Note } from "./types/lick";
import {
  gridToNotes, spellingForKey, noteAtStep, notesToAbc, notesToGrid, setStepPitch, toggleStep, transposeStep,
  type Grid,
} from "./sequencer/grid";
import { suggestPitch } from "./sequencer/suggest";
import { Header } from "./components/Header";
import { Display } from "./components/Display";
import { SheetMusic } from "./components/SheetMusic";
import { TransportControls } from "./components/TransportControls";
import { ModeToggle } from "./components/ModeToggle";
import { Piano } from "./components/Piano";
import { Pathway, type StudioSet } from "./components/Pathway";
import { Sequencer } from "./components/Sequencer";
import { GrooveControls } from "./components/GrooveControls";
import { JoinGate, PeerCursors, RoomBar } from "./components/JamRoom";
import { useJamRoom } from "./jam/useJamRoom";
import { newRoomId, readName, readRoomId, saveName, writeRoomId } from "./jam/local";
import { beatsSince, type JamPeer } from "../functions/_shared/jam";
import { GROOVE_STYLES, type GrooveStyle } from "./audio/groove";
import { parseLick } from "./utils/lick-validation";
import { unlockAudio } from "./utils/audio-unlock";
import { callBand, loadBed, type BandMode } from "./audio/bed";
import { swingAmount } from "./audio/listen";
import { GROOVE_SWING_SUBDIVISION } from "./audio/groove";
import { cleanBedRequest, type Bed } from "../functions/_shared/bed";

const STUDIO_SETS: StudioSet[] = [
  { id: "soul", title: "R&B / soul set", blurb: "Syncopated call-and-response phrases that leave room for the groove.", licks: SOUL_LICKS },
  { id: "jazz", title: "Jazz studio set", blurb: "Three original licks, then a short tune.", licks: CURATED_LICKS },
];
/** An ABC tie ("-" outside chord-symbol quotes and header lines). */
const hasTie = (abc: string) =>
  abc.split("\n").filter(l => !/^[A-Za-z]:/.test(l)).join(" ").replace(/"[^"]*"/g, "").includes("-");

const ALL_STUDIO = STUDIO_SETS.flatMap(set => set.licks.map(c => ({ set, c })));

type Mode = "listen" | "practice";
const noop = () => {};
// Trial switch while the three ways of calling the band are compared (labelled, not final):
// ?band=drums (AI drums, the app plays the changes), ?band=band (full AI band, kept only
// if it follows the chart) or ?band=auto (full band, falling back to drums).
const BAND_MODE: BandMode = (() => {
  const mode = new URLSearchParams(window.location.search).get("band");
  return mode === "band" || mode === "auto" ? mode : "drums";
})();

function App() {
  const { lick: sourceLick, loading, error, newLick, isDaily, notesPending, selectLick, showDaily } = useLick();
  const [mode, setMode] = useState<Mode>("listen");
  const [flash, setFlash] = useState<{ midi: number; kind: "hit" | "miss"; id: number } | null>(null);
  const flashId = useRef(0);

  // --- Jam room: with ?room=<id>, the lick, edits, band settings and transport
  // below are shared with everyone in the room. Without it nothing here runs. ---
  const [roomId, setRoomId] = useState(readRoomId);
  const [playerName, setPlayerName] = useState(readName);
  const [audioReady, setAudioReady] = useState(false);
  const [toneReady, setToneReady] = useState(false);
  const inRoom = roomId !== null;
  // Peers' keys sound through the playback hook, which is created further down.
  const remoteNote = useRef<(peerId: string, on: boolean, pitch: string) => void>(noop);
  const onRemoteNote = useCallback((peerId: string, on: boolean, pitch: string) => remoteNote.current(peerId, on, pitch), []);
  const jam = useJamRoom(roomId, playerName, onRemoteNote);
  const { set: jamSet, seed: jamSeed, sendNote, sendCursor, sendStep, rename: jamRename, serverNow } = jam;
  const shared = jam.shared;
  const roomLick = shared?.lick ?? null;
  // Same lick means same content, not just the same id: a daily lick can be
  // regenerated under its date.
  const sameLick = useMemo(
    () => roomLick !== null && roomLick.id === sourceLick.id && JSON.stringify(roomLick) === JSON.stringify(sourceLick),
    [roomLick, sourceLick],
  );
  /** The room has welcomed us and this browser is showing the room's lick. */
  const roomSynced = shared !== null && sameLick;

  // Warm the Tone.js chunk on the user's first interaction anywhere on the
  // page, so it's cached by the time they hit Play / a piano key. Kept out of
  // the initial bundle (dynamic import) but hidden behind the first gesture's
  // network idle rather than paid for on Play.
  useEffect(() => {
    const preload = () => {
      void loadTone().then(preloadPianoSampler).catch(err => console.warn("[audio] preload failed:", err));
    };
    window.addEventListener("pointerdown", preload, { once: true });
    window.addEventListener("keydown", preload, { once: true });
    return () => {
      window.removeEventListener("pointerdown", preload);
      window.removeEventListener("keydown", preload);
    };
  }, []);

  // --- Sequencer edits: one override per lick. The notation is regenerated from
  // the edited notes, so the staff, pads and playback all read the same notes. ---
  const [edit, setEdit] = useState<{ id: string; notes: Note[] } | null>(null);
  const [armed, setArmed] = useState<number | null>(null);
  const [armedFor, setArmedFor] = useState(sourceLick.id);
  const [editorOpen, setEditorOpen] = useState(inRoom);
  if (armedFor !== sourceLick.id) {
    setArmedFor(sourceLick.id);
    setArmed(null);
    setEdit(null);
  }
  // In a room the edit is the room's; on your own it is local state.
  const editNotes: Note[] | null = inRoom
    ? (roomSynced ? (shared.notes as Note[] | null) : null)
    : edit && edit.id === sourceLick.id ? edit.notes : null;
  const edited = editNotes !== null;
  // Once the notes are complete, the staff is always drawn from them (not from
  // the lick's own ABC, which a generated lick can get wrong), so what you read,
  // what the pads show and what you hear are one list of notes.
  const lick: Lick = useMemo(() => {
    const notes = editNotes ?? sourceLick.notes;
    if (notesPending || notes.length === 0) return sourceLick;
    try {
      const abc = notesToAbc(notes, {
        key: sourceLick.key, timeSignature: sourceLick.timeSignature, bars: sourceLick.bars, chords: sourceLick.chords,
      });
      // A tie (a generated note crossing a bar line) adds a staff element and
      // would shift the note highlight; keep the lick's own ABC for those.
      if (hasTie(abc)) return { ...sourceLick, notes };
      return { ...sourceLick, notes, abc };
    } catch (err) {
      console.warn("[sequencer] could not write notation from notes:", err);
      return { ...sourceLick, notes };
    }
  }, [sourceLick, editNotes, notesPending]);
  const grid = useMemo(
    () => (notesPending ? null : notesToGrid(lick.notes, lick.bars, lick.timeSignature)),
    [lick.notes, lick.bars, lick.timeSignature, notesPending],
  );

  // --- AI band: a generated backing track for this lick. In a room it is the
  // room's (everyone loads the same audio); on your own it is local state. ---
  const [soloBed, setSoloBed] = useState<{ lick: string; bed: Bed } | null>(null);
  const [bedBuffer, setBedBuffer] = useState<{ id: string; buffer: AudioBuffer } | null>(null);
  // `straight`: the bed (by id) whose drummer played even eighths under a lick written to swing.
  const [band, setBand] = useState<{ calling: boolean; error: string | null; failed: string | null; straight?: string }>({ calling: false, error: null, failed: null });
  const sharedBed: Bed | null = inRoom
    ? (roomSynced ? shared.bed ?? null : null)
    : soloBed?.lick === sourceLick.id ? soloBed.bed : null;
  // A bed whose audio would not load here (expired, or a made-up id from another
  // player) is set aside: this window carries on with the built-in band.
  const bedInfo = sharedBed && sharedBed.id !== band.failed ? sharedBed : null;
  const bedLoaded = bedInfo !== null && bedBuffer?.id === bedInfo.id;
  useEffect(() => {
    if (!bedInfo || bedLoaded) return;
    let live = true;
    loadBed(bedInfo)
      .then(({ id, buffer }) => {
        if (!live) return;
        setBedBuffer({ id, buffer });
        setBand(prev => ({ ...prev, error: null }));
      })
      .catch(err => {
        // Leaves `calling` alone: this window may have its own request in flight.
        if (live) setBand(prev => ({ ...prev, failed: bedInfo.id, error: err instanceof Error ? err.message : "The band's audio would not load." }));
      });
    return () => { live = false; };
  }, [bedInfo, bedLoaded]);
  // Where this window is now, so a band that arrives after the player has moved
  // to another lick or room is turned away.
  const here = useRef({ lick: sourceLick.id, room: roomId });
  useEffect(() => { here.current = { lick: sourceLick.id, room: roomId }; });
  const bed = useMemo(
    () => (bedInfo && bedBuffer?.id === bedInfo.id ? { ...bedInfo, buffer: bedBuffer.buffer } : null),
    [bedInfo, bedBuffer],
  );

  const playback = usePlayback(lick.notes, lick.tempo, { id: lick.id, swing: lick.swing, chords: lick.chords, timeSignature: lick.timeSignature, genre: lick.genre }, bed);
  const practice = usePracticeMode(lick.notes);
  const narrow = useMediaQuery("(max-width: 640px)");
  const pianoRange = computePianoRange(lick.notes, { compact: narrow });
  const studio = ALL_STUDIO.find(({ c }) => c.lick.id === lick.id);
  const studioEyebrow = studio
    ? `${studio.set.title} · Level ${studio.c.level} ${studio.c.kind} · ${lick.bars} bars${edited ? " · edited" : ""}`
    : edited ? `Edited · ${lick.bars} bars` : undefined;

  // Destructure the stable (useCallback) fns so these wrappers keep a stable
  // identity across a playback sweep — otherwise depending on the whole
  // `playback` object (recreated each render) rebuilds them every note tick and
  // defeats the memo on Header/Piano.
  const {
    stop: stopPlayback, noteOn, noteOff, setTempo, setSwing, setGrooveStyle, setDrumsEnabled, setBassEnabled,
    setChordsEnabled, play, playSynced, resync, pause, isPlaying,
  } = playback;
  const { checkNote } = practice;

  useEffect(() => {
    remoteNote.current = (peerId, on, pitch) => (on ? noteOn(pitch, peerId) : noteOff(pitch, peerId));
  }, [noteOn, noteOff]);

  // Band controls: in a room every change also goes to the room.
  // The band plays at one tempo, so a different tempo sends it home (the room applies the same rule).
  const changeTempo = useCallback((bpm: number) => {
    setTempo(bpm);
    if (inRoom) jamSet({ tempo: bpm });
    else setSoloBed(prev => (prev && prev.bed.bpm !== bpm ? null : prev));
  }, [inRoom, jamSet, setTempo]);

  const bandTempo = playback.tempo;
  const bandRequest = useMemo(
    () => cleanBedRequest({ genre: lick.genre, key: lick.key, tempo: Math.round(bandTempo), bars: lick.bars, chords: lick.chords }),
    [lick.genre, lick.key, lick.bars, lick.chords, bandTempo],
  );
  const handleCallBand = useCallback(async () => {
    if (!bandRequest) return;
    const asked = { lick: sourceLick.id, room: roomId };
    const moved = () => here.current.lick !== asked.lick || here.current.room !== asked.room;
    setBand({ calling: true, error: null, failed: null });
    try {
      const { buffer, swingRatio, ...take } = await callBand(bandRequest, BAND_MODE, GROOVE_SWING_SUBDIVISION[playback.grooveStyle]);
      const info: Bed = { id: take.id, kind: take.kind, bpm: take.bpm, bars: take.bars, offset: take.offset, rate: take.rate };
      // The line swings as hard as the band it was given: play the app's parts on the band's off-beats.
      const swing = swingRatio === null ? undefined : swingAmount(swingRatio);
      if (moved()) {
        setBand({ calling: false, error: null, failed: null });
        return;
      }
      setBedBuffer({ id: info.id, buffer });
      // Named for the lick it was made for: a room that has moved on refuses it.
      if (inRoom) jamSet(swing === undefined ? { bed: info } : { bed: info, swing }, sourceLick.id);
      else {
        setSoloBed({ lick: sourceLick.id, bed: info });
        setTempo(info.bpm);
        if (swing !== undefined) setSwing(swing);
      }
      // A swing lick over a drummer who came back playing straight: say so, the lick now plays straight too.
      const straight = swing !== undefined && swing < 0.15 && (sourceLick.swing ?? 0) >= 0.3 ? info.id : undefined;
      setBand({ calling: false, error: null, failed: null, straight });
    } catch (err) {
      setBand({ calling: false, failed: null, error: moved() ? null : err instanceof Error ? err.message : "The band could not make it. Try again." });
    }
  }, [bandRequest, roomId, inRoom, jamSet, sourceLick.id, sourceLick.swing, setTempo, setSwing, playback.grooveStyle]);
  const handleDismissBand = useCallback(() => {
    if (inRoom) jamSet({ bed: null }, sourceLick.id);
    else setSoloBed(null);
  }, [inRoom, jamSet, sourceLick.id]);
  const changeSwing = useCallback((amount: number) => { setSwing(amount); if (inRoom) jamSet({ swing: amount }); }, [inRoom, jamSet, setSwing]);
  const changeGroove = useCallback((style: GrooveStyle) => { setGrooveStyle(style); if (inRoom) jamSet({ groove: style }); }, [inRoom, jamSet, setGrooveStyle]);
  const changeDrums = useCallback((on: boolean) => { setDrumsEnabled(on); if (inRoom) jamSet({ drums: on }); }, [inRoom, jamSet, setDrumsEnabled]);
  const changeBass = useCallback((on: boolean) => { setBassEnabled(on); if (inRoom) jamSet({ bass: on }); }, [inRoom, jamSet, setBassEnabled]);
  const changeChords = useCallback((on: boolean) => { setChordsEnabled(on); if (inRoom) jamSet({ chords: on }); }, [inRoom, jamSet, setChordsEnabled]);
  // In a room the transport is everyone's: play, pause and stop go through it.
  const startAll = useCallback(() => { if (inRoom) jamSet({ playing: true }); else play(); }, [inRoom, jamSet, play]);
  const stopAll = useCallback(() => { if (inRoom) jamSet({ playing: false }); else stopPlayback(); }, [inRoom, jamSet, stopPlayback]);

  // The room's lick is the lick, unless this player just picked another one
  // (then the room follows them). The first player in gives the room its lick.
  // The id of the lick this player was on when they asked for another one.
  const lickIntent = useRef<string | null>(null);
  const welcomed = shared !== null;
  const syncLick = useEffectEvent(() => {
    if (!shared) return;
    if (!shared.lick) {
      jamSeed({
        lick: { ...sourceLick }, tempo: playback.tempo, swing: playback.swing, groove: playback.grooveStyle,
        drums: playback.drumsEnabled, bass: playback.bassEnabled, chords: playback.chordsEnabled,
      });
    } else if (sameLick) {
      lickIntent.current = null;
    } else if (lickIntent.current !== null && lickIntent.current !== sourceLick.id) {
      lickIntent.current = null;
      jamSet({ lick: { ...sourceLick } });
    } else {
      // Also where a failed "new lick" lands: back on the old lick, so follow the room.
      lickIntent.current = null;
      try {
        selectLick(parseLick(shared.lick));
      } catch (err) {
        console.warn("[jam] the room's lick could not be shown:", err);
      }
    }
  });
  // Declared before the practice-tempo effect below, so a newly picked lick
  // reaches the room before its practice tempo does.
  useEffect(() => {
    if (welcomed && !loading && !notesPending) syncLick();
  }, [welcomed, roomLick, sourceLick, loading, notesPending]);

  // Follow the room's band settings.
  useEffect(() => {
    if (!shared || !roomSynced) return;
    if (playback.tempo !== shared.tempo) setTempo(shared.tempo);
    if (playback.swing !== shared.swing) setSwing(shared.swing);
    const groove = GROOVE_STYLES.find(g => g.value === shared.groove)?.value;
    if (groove && groove !== playback.grooveStyle) setGrooveStyle(groove);
    if (playback.drumsEnabled !== shared.drums) setDrumsEnabled(shared.drums);
    if (playback.bassEnabled !== shared.bass) setBassEnabled(shared.bass);
    if (playback.chordsEnabled !== shared.chords) setChordsEnabled(shared.chords);
  }, [
    shared, roomSynced, playback.tempo, playback.swing, playback.grooveStyle, playback.drumsEnabled, playback.bassEnabled,
    playback.chordsEnabled, setTempo, setSwing, setGrooveStyle, setDrumsEnabled, setBassEnabled, setChordsEnabled,
  ]);

  // Follow the room's transport: start on the shared downbeat (or, joining
  // late, wherever the loop is now), and stop when anyone stops.
  // While the connection is down the band stops here (Stop could not reach the
  // room); on reconnect it rejoins the loop wherever the room is.
  const roomPlaying = roomSynced && audioReady && !notesPending && jam.status === "open" && shared.playing;
  const roomStartAt = shared?.startAt ?? 0;
  const roomTempo = shared?.tempo ?? 0;
  // Read live: a tempo change moves the anchor, and the band picks its bars from this clock.
  const roomClock = useRef({ startAt: roomStartAt, tempo: roomTempo });
  useEffect(() => { roomClock.current = { startAt: roomStartAt, tempo: roomTempo }; });
  const startRoomTransport = useEffectEvent(() => {
    if (!shared) return;
    const { startAt, tempo, swing } = shared;
    roomClock.current = { startAt, tempo };
    playSynced({ beats: () => beatsSince(roomClock.current.startAt, roomClock.current.tempo, serverNow()), tempo, swing });
  });
  useEffect(() => {
    if (!inRoom) return;
    if (roomPlaying) startRoomTransport();
    else stopPlayback();
  }, [inRoom, roomPlaying, stopPlayback]);
  // Hold the loop to the room's clock: after a tempo change, and against slow drift.
  const drift = useRef<number | null>(null);
  useEffect(() => {
    if (!roomPlaying) return;
    const check = () => { drift.current = resync(beatsSince(roomStartAt, roomTempo, serverNow())); };
    check();
    const timer = window.setInterval(check, 2000);
    return () => window.clearInterval(timer);
  }, [roomPlaying, roomStartAt, roomTempo, resync, serverNow]);

  // Sound has to be switched on by a click before a room can play through this tab.
  useEffect(() => {
    if (!inRoom) return;
    let live = true;
    void loadTone().then(preloadPianoSampler).then(() => { if (live) setToneReady(true); }).catch(err => console.warn("[audio] preload failed:", err));
    return () => { live = false; };
  }, [inRoom]);
  const enableAudio = useCallback(() => {
    void unlockAudio().then(ok => { if (ok) setAudioReady(true); }).catch(noop);
  }, []);

  const handleStartRoom = useCallback(() => {
    stopPlayback();
    const id = newRoomId();
    writeRoomId(id);
    setRoomId(id);
    setEditorOpen(true);
    enableAudio();
  }, [enableAudio, stopPlayback]);
  const handleLeaveRoom = useCallback(() => {
    stopPlayback();
    writeRoomId(null);
    setRoomId(null);
  }, [stopPlayback]);
  const handleRename = useCallback((name: string) => {
    setPlayerName(name);
    saveName(name);
    jamRename(name);
  }, [jamRename]);

  // Diagnostics for the two-browser QA run (qa/jam.spec.ts): clock, drift, note delays.
  const noteDelays = jam.noteDelays;
  useEffect(() => {
    if (!inRoom) return;
    const debug = { serverNow, drift: () => drift.current, noteDelays };
    (window as unknown as { __jam?: typeof debug }).__jam = debug;
    return () => { delete (window as unknown as { __jam?: typeof debug }).__jam; };
  }, [inRoom, serverNow, noteDelays]);

  const handleNewLick = useCallback(() => {
    stopAll();
    lickIntent.current = sourceLick.id;
    newLick();
  }, [newLick, stopAll, sourceLick.id]);

  // Studio licks start at their practice tempo; the knob's brass tick keeps the goal tempo.
  const pendingTempo = useRef<number | null>(null);
  const handleSelectStudio = useCallback((c: CuratedLick) => {
    stopAll();
    if (c.lick.id === lick.id) {
      changeTempo(c.practiceTempo);
      return;
    }
    pendingTempo.current = c.practiceTempo;
    lickIntent.current = lick.id;
    selectLick(c.lick);
  }, [lick.id, selectLick, changeTempo, stopAll]);
  useEffect(() => {
    if (pendingTempo.current !== null) {
      changeTempo(pendingTempo.current);
      pendingTempo.current = null;
    }
  }, [lick.id, changeTempo]);

  const handleToday = useCallback(() => {
    stopAll();
    lickIntent.current = sourceLick.id;
    showDaily();
  }, [showDaily, stopAll, sourceLick.id]);

  const handleModeChange = useCallback((next: Mode) => {
    stopAll();
    setMode(next);
  }, [stopAll]);

  // --- Sequencer editing ---
  const beatsPerBar = meterBeats(lick.timeSignature) ?? 4;
  // In a room, only once this browser shows the room's lick (never mid hand-off).
  const canEdit = mode === "listen" && grid !== null && editorOpen && (!inRoom || roomSynced);
  // No chord-change splits here: they would re-cut notes the user never touched
  // (a note held across a change). Only bar lines and unwritable lengths split.
  const commitGrid = useCallback((g: Grid) => {
    const notes = gridToNotes(g);
    if (inRoom) jamSet({ notes }, sourceLick.id);
    else setEdit({ id: sourceLick.id, notes });
  }, [sourceLick.id, inRoom, jamSet]);
  // Show the room which pad this player has selected.
  useEffect(() => {
    if (inRoom) sendStep(canEdit ? armed : null);
  }, [inRoom, canEdit, armed, sendStep]);

  // A short audition of an edited step, unless the transport is already playing it.
  const audition = useCallback((pitch: string) => {
    if (isPlaying) return;
    noteOn(pitch);
    window.setTimeout(() => noteOff(pitch), 220);
  }, [isPlaying, noteOn, noteOff]);

  const handlePad = useCallback((step: number) => {
    if (!grid || !canEdit) return;
    const hit = noteAtStep(grid, step);
    if (hit?.isOnset && armed !== step) {
      setArmed(step);
      audition(hit.note.pitch);
      return;
    }
    const prev = [...grid.notes].reverse().find(n => n.step < step);
    const res = toggleStep(grid, step, suggestPitch(sourceLick.chords, beatsPerBar, step, prev ? pitchToMidiOrNull(prev.pitch) : null));
    commitGrid(res.grid);
    setArmed(res.armed);
    const added = res.armed !== null ? noteAtStep(res.grid, res.armed) : null;
    if (added) audition(added.note.pitch);
  }, [grid, canEdit, armed, audition, sourceLick.chords, beatsPerBar, commitGrid]);

  const handleNudge = useCallback((step: number, semitones: number) => {
    if (!grid || !canEdit) return;
    const next = transposeStep(grid, step, semitones, undefined, spellingForKey(sourceLick.key));
    commitGrid(next);
    setArmed(step);
    const moved = noteAtStep(next, step);
    if (moved) audition(moved.note.pitch);
  }, [grid, canEdit, commitGrid, audition, sourceLick.key]);

  const handleClear = useCallback((step: number) => {
    if (!grid || !canEdit) return;
    const hit = noteAtStep(grid, step);
    if (!hit?.isOnset) return;
    commitGrid(toggleStep(grid, step, hit.note.pitch).grid);
    setArmed(null);
  }, [grid, canEdit, commitGrid]);

  const handleRevert = useCallback(() => {
    if (inRoom) jamSet({ notes: null }, sourceLick.id);
    else setEdit(null);
    setArmed(null);
  }, [inRoom, jamSet, sourceLick.id]);

  const handleNoteOn = useCallback(
    (pitch: string, midi: number) => {
      noteOn(pitch);
      if (inRoom) sendNote(true, pitch);
      if (mode === "practice") {
        const result = checkNote(pitch);
        setFlash({ midi, kind: result === "correct" ? "hit" : "miss", id: ++flashId.current });
      } else if (canEdit && grid && armed !== null && noteAtStep(grid, armed)?.isOnset) {
        // Listen mode with a selected pad: the key you play becomes its pitch.
        commitGrid(setStepPitch(grid, armed, pitch));
      }
    },
    [noteOn, inRoom, sendNote, mode, checkNote, canEdit, grid, armed, commitGrid],
  );
  const handleNoteOff = useCallback((pitch: string) => {
    noteOff(pitch);
    if (inRoom) sendNote(false, pitch);
  }, [noteOff, inRoom, sendNote]);

  // Who is holding which key, and who has which pad selected.
  const { peers, held, steps: peerSteps } = jam;
  const remoteKeys = useMemo(() => {
    const keys: Record<number, string> = {};
    for (const peer of peers) {
      for (const pitch of held[peer.id] ?? []) {
        const midi = pitchToMidiOrNull(pitch);
        if (midi !== null) keys[midi] = peer.color;
      }
    }
    return keys;
  }, [peers, held]);
  const remotePads = useMemo(() => {
    const pads: Record<number, JamPeer> = {};
    for (const peer of peers) {
      const step = peerSteps[peer.id];
      if (step !== undefined) pads[step] = peer;
    }
    return pads;
  }, [peers, peerSteps]);
  const playingPeers = useMemo(() => peers.filter(p => (held[p.id]?.length ?? 0) > 0).map(p => p.id), [peers, held]);

  const handlePointerMove = useCallback((e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    sendCursor((e.clientX - box.left) / box.width, (e.clientY - box.top) / box.height);
  }, [sendCursor]);
  const handlePointerLeave = useCallback(() => sendCursor(-1, -1), [sendCursor]);

  // Space toggles the transport (unless a control has focus and wants it).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.repeat) return;
      if (e.target instanceof HTMLElement && e.target !== document.body) return;
      e.preventDefault();
      if (notesPending && !isPlaying) return;
      if (inRoom) {
        if (isPlaying) stopAll();
        else if (roomSynced && audioReady) startAll();
      } else if (isPlaying) pause();
      else play();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isPlaying, pause, play, notesPending, inRoom, roomSynced, audioReady, startAll, stopAll]);

  // --- What the display and keybed describe right now ---
  const onsets = useMemo(() => noteOnsets(lick.notes), [lick.notes]);
  const sortedChords = useMemo(
    () => [...lick.chords].sort((a, b) => a.bar - b.bar || a.beat - b.beat),
    [lick.chords],
  );

  const focusIndex = mode === "practice" ? practice.currentNoteIndex : playback.currentNoteIndex;
  const focusPitch = focusIndex >= 0 ? lick.notes[focusIndex]?.pitch : undefined;
  const focusMidi = focusPitch ? pitchToMidiOrNull(focusPitch) : null;
  const focusBeat =
    mode === "listen" && playback.currentBeat >= 0 && focusIndex < 0
      ? playback.currentBeat
      : focusIndex >= 0 ? onsets[focusIndex] ?? 0 : 0;
  const active = chordAtBeat(sortedChords, focusBeat, beatsPerBar);
  const activeChordIndex = active?.index ?? 0;
  const chordTones = useMemo(
    () => (sortedChords[activeChordIndex] ? chordPitchClasses(sortedChords[activeChordIndex].chord) : []),
    [sortedChords, activeChordIndex],
  );

  const highlightedMidi = mode === "listen" ? focusMidi : null;
  const targetMidi = mode === "practice" && practice.showHint ? focusMidi : null;
  const displayBeat = mode === "listen" && playback.currentBeat >= 0 ? playback.currentBeat : focusBeat;

  return (
    <main className="mx-auto max-w-5xl px-3 py-5 sm:px-6 sm:py-9 space-y-8">
      <div
        className="chassis relative p-4 sm:p-7 space-y-5"
        onPointerMove={inRoom ? handlePointerMove : undefined}
        onPointerLeave={inRoom ? handlePointerLeave : undefined}
      >
        <Header
          onNewLick={handleNewLick}
          loading={loading}
          lickTitle={lick.title}
          lickKey={lick.key}
          lickGenre={lick.genre}
          eyebrow={studioEyebrow}
          isDaily={isDaily}
          lickId={lick.id}
          tempo={lick.tempo}
        />

        <RoomBar
          inRoom={inRoom}
          status={jam.status}
          self={jam.self}
          peers={peers}
          name={playerName}
          pingMs={jam.pingMs}
          playing={playingPeers}
          onStart={handleStartRoom}
          onLeave={handleLeaveRoom}
          onRename={handleRename}
        />

        {error && (
          <p role="alert" className="well-sm px-4 py-2.5 text-sm" style={{ color: "var(--miss)" }}>
            {error}
          </p>
        )}

        <Display
          chords={sortedChords}
          bars={lick.bars}
          beatsPerBar={beatsPerBar}
          beat={displayBeat}
          pulsing={mode === "listen" && playback.isPlaying}
          activeChordIndex={activeChordIndex}
          note={focusPitch && focusMidi !== null ? { name: focusPitch, midi: focusMidi } : null}
          mode={mode}
          practice={{
            step: practice.currentIndex,
            total: practice.total,
            misses: practice.misses,
            complete: practice.isComplete,
            result: practice.lastResult,
          }}
        />

        <SheetMusic
          abc={lick.abc}
          narrow={narrow}
          currentNoteIndex={focusIndex}
          completedNotes={mode === "practice" ? (practice.isComplete ? lick.notes.length : practice.currentNoteIndex) : undefined}
        />

        <TransportControls
          isPlaying={playback.isPlaying}
          onPlay={inRoom ? startAll : playback.play}
          onPause={inRoom ? stopAll : playback.pause}
          onStop={stopAll}
          tempo={playback.tempo}
          originalTempo={lick.tempo}
          onTempoChange={changeTempo}
          swing={playback.swing}
          originalSwing={lick.swing ?? 0}
          onSwingChange={changeSwing}
          loopEnabled={inRoom || playback.loopEnabled}
          onLoopToggle={inRoom ? noop : playback.setLoopEnabled}
          clickEnabled={playback.clickEnabled}
          onClickToggle={playback.setClickEnabled}
          playDisabled={notesPending || (inRoom && !(roomSynced && audioReady))}
        />

        {playback.audioNotice && (
          <p role="status" className="panel-label">{playback.audioNotice}</p>
        )}

        <GrooveControls
          style={playback.grooveStyle}
          onStyleChange={changeGroove}
          drumsEnabled={playback.drumsEnabled}
          onDrumsToggle={changeDrums}
          bassEnabled={playback.bassEnabled}
          onBassToggle={changeBass}
          chordsEnabled={playback.chordsEnabled}
          onChordsToggle={changeChords}
          band={band.calling ? "calling" : !bedInfo ? "off" : bedLoaded ? "on" : "loading"}
          bandKind={bedInfo?.kind ?? "band"}
          bandNote={band.error
            ?? (lick.timeSignature !== "4/4" || !bandRequest ? "The band plays 4/4 licks between 50 and 200 bpm."
              : bedInfo && band.straight === bedInfo.id ? "This drummer played straight eighths, so the lick plays straight too. Send the band home and call it again for another take."
                : null)}
          bandAvailable={lick.timeSignature === "4/4" && bandRequest !== null && !notesPending && (!inRoom || roomSynced)}
          onBandCall={handleCallBand}
          onBandDismiss={handleDismissBand}
        />

        <div className="flex flex-col gap-3 border-t border-[var(--plate-lo)] pt-5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <ModeToggle mode={mode} onModeChange={handleModeChange} />
          {mode === "practice" ? (
            <div className="grid grid-cols-[1fr_auto] gap-2.5">
              <button type="button" className="cap h-11 px-3.5" aria-pressed={practice.showHint} onClick={practice.toggleHint}>
                <span className="led" aria-hidden="true" /> Show next key
              </button>
              <button type="button" className="cap h-11 px-3.5" onClick={practice.restart}>
                Restart
              </button>
            </div>
          ) : (
            <p className="panel-label">Listen first, then play it back note by note.</p>
          )}
        </div>

        <Piano
          lowMidi={pianoRange.low}
          highMidi={pianoRange.high}
          onNoteOn={handleNoteOn}
          onNoteOff={handleNoteOff}
          highlightedMidi={highlightedMidi}
          chordTones={chordTones}
          targetMidi={targetMidi}
          flash={flash}
          remoteKeys={remoteKeys}
        />

        <details
          open={editorOpen}
          onToggle={e => {
            setEditorOpen(e.currentTarget.open);
            if (!e.currentTarget.open) setArmed(null);
          }}
        >
          <summary className="cap w-fit cursor-pointer px-4 py-3 text-sm">
            <span aria-hidden="true">{editorOpen ? "▾" : "▸"}</span>
            Advanced editing{edited ? " · edited" : ""}
          </summary>
          {editorOpen && (
            <div className="mt-3">
              <Sequencer
                grid={grid}
                chords={sortedChords}
                beatsPerBar={beatsPerBar}
                armed={canEdit ? armed : null}
                editable={canEdit}
                edited={edited}
                target={mode === "practice" && practice.showHint && focusIndex >= 0 ? Math.round((onsets[focusIndex] ?? 0) * 4) : null}
                steps={playback.steps}
                peerPads={remotePads}
                onPad={handlePad}
                onNudge={handleNudge}
                onClear={handleClear}
                onRevert={handleRevert}
              />
            </div>
          )}
        </details>

        {inRoom && <PeerCursors peers={peers} cursors={jam.cursors} />}
      </div>

      {inRoom && !audioReady && (
        <JoinGate
          lickTitle={lick.title}
          peers={peers}
          name={playerName}
          ready={toneReady}
          onRename={handleRename}
          onJoin={enableAudio}
          onLeave={handleLeaveRoom}
        />
      )}

      <Pathway
        sets={STUDIO_SETS}
        activeId={lick.id}
        isDaily={isDaily}
        disabled={loading}
        onSelect={handleSelectStudio}
        onToday={handleToday}
      />
    </main>
  );
}

export default App;
