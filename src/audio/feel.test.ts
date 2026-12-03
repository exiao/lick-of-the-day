import { describe, expect, it } from "vitest";
import type { Note } from "../types/lick";
import { performLine } from "./feel";

const n = (pitch: string, duration: string, articulation?: Note["articulation"], velocity?: number): Note => ({ pitch, duration, articulation, velocity });

// A swung line: 8ths on and off the beat, a rest, a short tag and a long last note.
const line: Note[] = [
  n("D4", "8n"), n("F4", "8n"), n("A4", "8n"), n("C5", "8n"), n("B4", "8n"), n("G4", "8n"), n("rest", "4n"),
  n("E4", "8n", "staccato"), n("G4", "8n", "ghost", 0.9), n("C5", "8n", "legato"), n("A4", "8n"), n("rest", "8n"), n("G4", "8n"), n("E4", "4n"),
];

describe("performLine", () => {
  it("never plays a note early, and keeps rests silent", () => {
    for (const genre of ["jazz", "blues", "rnb", "funk", "bossa"] as const) {
      const played = performLine(line, genre);
      expect(played.map(p => p === null)).toEqual(line.map(x => x.pitch === "rest"));
      for (const p of played) if (p) expect(p.lagBeats, genre).toBeGreaterThanOrEqual(0);
    }
  });

  it("lays the beat back and keeps the off-beats close to the drums in jazz, and plays funk on top", () => {
    const jazz = performLine(line, "jazz");
    const on = [0, 2, 4].map(i => jazz[i]!.lagBeats);
    const off = [1, 3, 5].map(i => jazz[i]!.lagBeats);
    expect(Math.min(...on)).toBeGreaterThan(Math.max(...off) + 0.01);
    // About 15 ms at 140 bpm: behind the beat, not late.
    for (const lag of on) expect(lag * (60 / 140)).toBeLessThan(0.025);
    for (const p of performLine(line, "funk")) if (p) expect(p.lagBeats).toBeLessThan(0.012);
  });

  it("never lays a quick note back further than the note it leads into", () => {
    // A 32nd just before the beat, then an accent on the beat (which speaks early):
    // under heavy swing the two sit milliseconds apart, so the 32nd must not lag more.
    const quick: Note[] = [n("C4", "8n."), n("D4", "16n"), n("rest", "8n."), n("E4", "32n"), n("F4", "32n"), n("G4", "4n", "accent"), n("A4", "32n"), n("rest", "8n."), n("rest", "16n")];
    for (const genre of ["jazz", "rnb", "blues"] as const) {
      const played = performLine(quick, genre);
      for (const i of [3, 4]) expect(played[i]!.lagBeats, `${genre} note ${i}`).toBeLessThanOrEqual(played[i + 1]!.lagBeats);
      // The same across the loop point, and for a 16th after the off-beat of an 8th-note swing.
      const loop: Note[] = [n("C4", "4n", "accent"), n("rest", "2n"), n("D4", "8n"), n("E4", "16n"), n("F4", "32n"), n("G4", "32n")];
      const round = performLine(loop, genre);
      expect(round[5]!.lagBeats, `${genre} seam`).toBeLessThanOrEqual(round[0]!.lagBeats);
      expect(round[4]!.lagBeats).toBeLessThanOrEqual(round[5]!.lagBeats);
      const sixteenth: Note[] = [n("C4", "8n."), n("D4", "16n"), n("E4", "4n", "accent"), n("rest", "2n")];
      const late = performLine(sixteenth, genre, "8n");
      expect(late[1]!.lagBeats, `${genre} 16th before an accent`).toBeLessThanOrEqual(late[2]!.lagBeats);
      // And never by more than a quarter of its own length.
      expect(played[6]!.lagBeats).toBeLessThanOrEqual(0.125 / 4 + 1e-9);
    }
  });

  it("swings the 16ths, not the 8ths, when the groove is a 16th pocket", () => {
    const sixteenths: Note[] = [n("C4", "16n"), n("D4", "16n"), n("E4", "16n"), n("F4", "16n"), n("G4", "4n")];
    const played = performLine(sixteenths, "rnb", "16n");
    expect(played[0]!.lagBeats).toBeGreaterThan(played[1]!.lagBeats);
    expect(played[2]!.lagBeats).toBeGreaterThan(played[3]!.lagBeats);
  });

  it("stops a staccato note dead, connects a legato one, and clips a short phrase ending", () => {
    const played = performLine(line, "jazz");
    const staccato = played[7]!;
    expect(staccato.soundBeats).toBeLessThan(0.25);
    expect(staccato.release).toBeLessThanOrEqual(0.1);
    const legato = played[9]!;
    expect(legato.soundBeats).toBeGreaterThan(0.5); // overlaps the next note
    const plain = played[1]!;
    expect(plain.soundBeats).toBeGreaterThan(0.45);
    expect(plain.soundBeats).toBeLessThanOrEqual(0.5); // reaches the next note without smearing into it
    expect(plain.release).toBeLessThan(0.3);
    const ending = played[10]!; // an 8th before a rest
    expect(ending.soundBeats).toBeLessThan(0.4);
    const last = played[13]!; // a long last note rings
    expect(last.soundBeats).toBeGreaterThan(0.9);
    expect(last.release).toBeGreaterThan(plain.release);
  });

  it("keeps a ghost note quiet whatever velocity was written, and lifts the top of the shape", () => {
    const played = performLine(line, "jazz");
    expect(played[8]!.velocity).toBeLessThan(0.45);
    expect(played[8]!.attack).toBeGreaterThan(0);
    // C5 (index 3) is the peak of the first phrase and an off-beat leading on: the loudest plain note.
    const plain = [0, 1, 2, 3, 4, 5].map(i => played[i]!.velocity);
    expect(Math.max(...plain)).toBe(played[3]!.velocity);
    for (const p of played) if (p) expect(p.velocity).toBeLessThanOrEqual(1);
  });

  it("plays the same line the same way every time", () => {
    expect(performLine(line, "jazz")).toEqual(performLine(line, "jazz"));
    expect(performLine(line, "jazz", "8n", 3)).toEqual(performLine(line, "jazz", "8n", 3));
  });

  it("shapes a phrase with real dynamics: up to its peak and away, not one flat level", () => {
    // A plain rising and falling run: a player swells into the top note and backs off.
    const arc: Note[] = ["C4", "D4", "E4", "F4", "G4", "A4", "B4", "C5", "B4", "A4", "G4", "F4", "E4", "D4", "C4", "rest"].map(p => n(p, "8n"));
    arc[arc.length - 1] = n("rest", "8n");
    const v = performLine(arc, "jazz").slice(0, 15).map(p => p!.velocity);
    // A swell of several decibels across the phrase (velocity is linear gain).
    expect(20 * Math.log10(Math.max(...v) / Math.min(...v))).toBeGreaterThan(4);
    const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
    expect(mean(v.slice(5, 10))).toBeGreaterThan(mean(v.slice(0, 3)) + 0.05);
    expect(mean(v.slice(5, 10))).toBeGreaterThan(mean(v.slice(12, 15)) + 0.05);
  });

  it("plays each pass of the loop a little differently, keeping the timing rules", () => {
    const passes = [0, 1, 2, 3].map(pass => performLine(line, "jazz", "8n", pass));
    const velocities = passes.map(p => p.map(x => x?.velocity ?? 0).join());
    expect(new Set(velocities).size).toBe(4);
    for (const played of passes) {
      for (const p of played) if (p) expect(p.lagBeats).toBeGreaterThanOrEqual(0);
      expect(played[8]!.velocity).toBeLessThan(0.45);
      const on = [0, 2, 4].map(i => played[i]!.lagBeats);
      const off = [1, 3, 5].map(i => played[i]!.lagBeats);
      expect(Math.min(...on)).toBeGreaterThan(Math.max(...off));
    }
  });
});
