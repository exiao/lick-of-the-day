import { describe, expect, it } from "vitest";
import type { Chord } from "../types/lick";
import { chordRootPc, chordToneIntervals } from "../utils/chords";
import { buildComp, voiceLead } from "./comping";

const PC: Record<string, number> = { C: 0, Db: 1, D: 2, Eb: 3, E: 4, F: 5, Gb: 6, G: 7, Ab: 8, A: 9, Bb: 10, B: 11 };
const midi = (p: string) => { const m = /^([A-G]b?)(\d)$/.exec(p)!; return (Number(m[2]) + 1) * 12 + PC[m[1]]; };
const pcs = (v: number[]) => v.map(x => x % 12);
const third = (c: string) => (chordRootPc(c)! + chordToneIntervals(c)[1]) % 12;
const seventh = (c: string) => (chordRootPc(c)! + chordToneIntervals(c)[3]) % 12;

const iiVI: Chord[] = [{ chord: "Dm7", bar: 1, beat: 1 }, { chord: "G7", bar: 2, beat: 1 }, { chord: "Cmaj7", bar: 3, beat: 1 }, { chord: "A7b9", bar: 4, beat: 1 }];
const vamp: Chord[] = [{ chord: "Cm9", bar: 1, beat: 1 }, { chord: "F13", bar: 2, beat: 1 }, { chord: "Cm9", bar: 3, beat: 1 }, { chord: "F13", bar: 4, beat: 1 }];

describe("voiceLead", () => {
  it("gives every chord its 3rd and 7th, leaves the root to the bass, and stays under the lick", () => {
    const symbols = ["Dm7", "G7", "Cmaj7", "A7b9", "Em7b5", "Cm9", "F13", "Bbmaj9", "Eb7#9", "Abm7", "Db7", "Gbmaj7"];
    voiceLead(symbols).forEach((v, i) => {
      const c = symbols[i];
      expect(pcs(v!), c).toContain(third(c));
      expect(pcs(v!), c).toContain(seventh(c));
      if (!/b5/.test(c)) expect(pcs(v!), c).not.toContain(chordRootPc(c));
      // Between C3 and F4: under a lick that lives around C4 to C6, not on top of it.
      expect(Math.min(...v!), c).toBeGreaterThanOrEqual(48);
      expect(Math.max(...v!), c).toBeLessThanOrEqual(65);
    });
  });

  it("keeps the top voice under F4 even when a move from above would be smaller", () => {
    for (const v of voiceLead(["Ebmaj7", "F#m7", "Bmaj7", "E7", "Abm7"])) expect(Math.max(...v!)).toBeLessThanOrEqual(65);
  });

  it("moves each voice by a step or less through ii-V-I: the 7th falls to the next 3rd", () => {
    const [ii, V, I] = voiceLead(["Dm7", "G7", "Cmaj7"]) as number[][];
    for (const [a, b] of [[ii, V], [V, I]]) {
      a.forEach((note, i) => expect(Math.abs(note - b[i])).toBeLessThanOrEqual(2));
    }
    // C (the 7th of Dm7) resolves to B (the 3rd of G7) in the same voice.
    const voice = ii.findIndex(x => x % 12 === 0);
    expect(V[voice] % 12).toBe(11);
  });

  it("plays A natural, not A flat, on F13 in a C minor vamp", () => {
    const [, f13] = voiceLead(["Cm9", "F13"]) as number[][];
    expect(pcs(f13)).toContain(9);
    expect(pcs(f13)).not.toContain(8);
  });

  it("reads Fdom7 as F7, and keeps a diminished triad a triad", () => {
    const [dom, dim, dim7] = voiceLead(["Fdom7", "Cdim", "Cdim7"]) as number[][];
    expect(pcs(dom)).toEqual(expect.arrayContaining([9, 3])); // A and Eb
    expect(pcs(dim).sort()).toEqual([0, 3, 6]);
    expect(pcs(dim7)).toContain(9);
  });

  it("lays out for a bar with no chord", () => {
    expect(voiceLead(["N.C.", "C7"])[0]).toBeNull();
  });
});

describe("buildComp", () => {
  it("sounds every chord, in the chord that is sounding or about to arrive", () => {
    for (const style of ["swing", "backbeat", "pocket"] as const) {
      for (const chords of [iiVI, vamp]) {
        const hits = buildComp(style, chords, 4, 4);
        expect(hits.length).toBeGreaterThanOrEqual(4);
        for (const [bar, c] of chords.entries()) {
          const here = hits.filter(h => h.step >= bar * 16 - 2 && h.step < bar * 16 + 16
            && h.pitches.map(midi).map(m => m % 12).includes(third(c.chord)) && h.pitches.map(midi).map(m => m % 12).includes(seventh(c.chord)));
          expect(here.length, `${style} bar ${bar + 1} ${c.chord}`).toBeGreaterThan(0);
        }
        for (const h of hits) {
          const bar = Math.floor(h.step / 16);
          const sounding = chords[bar].chord;
          const arriving = chords[(bar + 1) % 4].chord;
          const notes = h.pitches.map(midi).map(m => m % 12);
          const fits = (c: string) => notes.includes(third(c)) && notes.includes(seventh(c));
          // A hit belongs to its bar's chord, or it is the push into the next one.
          expect(fits(sounding) || (h.step % 16 === 14 && fits(arriving)), `${style} step ${h.step}`).toBe(true);
          expect(h.step).toBeGreaterThanOrEqual(0);
          expect(h.step).toBeLessThan(64);
        }
      }
    }
  });

  it("pushes into a new chord on the and of four, and never into the same chord", () => {
    const pushes = buildComp("swing", iiVI, 4, 4).filter(h => h.step % 16 === 14);
    expect(pushes.map(h => h.step)).toEqual([30, 62]);
    // The push at the end of bar 2 already plays Cmaj7 (E and B), not G7.
    expect(pushes[0].pitches.map(midi).map(m => m % 12)).toEqual(expect.arrayContaining([4, 11]));
    const still: Chord[] = [{ chord: "C7", bar: 1, beat: 1 }];
    expect(buildComp("swing", still, 4, 4).some(h => h.step % 16 === 14)).toBe(false);
  });

  it("changes chord in the middle of a bar when the chart does", () => {
    const split: Chord[] = [{ chord: "Dm7", bar: 1, beat: 1 }, { chord: "G7", bar: 1, beat: 3 }, { chord: "Cmaj7", bar: 2, beat: 1 }];
    const hits = buildComp("backbeat", split, 2, 4);
    const g7 = hits.filter(h => h.step >= 6 && h.step < 16 && h.pitches.map(midi).map(m => m % 12).includes(11));
    expect(g7.length).toBeGreaterThan(0);
    // The Dm7 that starts the bar is let go before G7 arrives.
    const first = hits.find(h => h.step === 0)!;
    expect(first.lengthSteps).toBeLessThanOrEqual(8);
  });

  it("lets go of a pushed chord before the next bar changes chord", () => {
    // Bar 3 is Dm7 for half a beat, then G7: the push into Dm7 must not ring over the G7.
    const chords: Chord[] = [{ chord: "Cmaj7", bar: 1, beat: 1 }, { chord: "A7", bar: 2, beat: 1 }, { chord: "Dm7", bar: 3, beat: 1 }, { chord: "G7", bar: 3, beat: 1.5 }, { chord: "Cmaj7", bar: 4, beat: 1 }];
    const push = buildComp("pocket", chords, 4, 4).find(h => h.step === 30)!;
    expect(push.step + push.lengthSteps).toBe(34);
  });

  it("marks the downbeat chord as tied when the last bar pushes into the top of the form", () => {
    const top = buildComp("swing", iiVI, 4, 4).filter(h => h.step === 0);
    expect(top.length).toBeGreaterThan(0);
    for (const h of top) expect(h.tied).toBe(true);
    // The push that plays it early is the one hit that crosses the loop point.
    expect(buildComp("swing", iiVI, 4, 4).filter(h => h.seamPush).map(h => h.step)).toEqual([62]);
    // No push across the seam when the form ends on the chord it starts on.
    const still: Chord[] = [{ chord: "C7", bar: 1, beat: 1 }, { chord: "F7", bar: 2, beat: 1 }, { chord: "C7", bar: 3, beat: 1 }];
    for (const h of buildComp("swing", still, 4, 4)) expect(h.tied).toBeUndefined();
  });

  it("lays out under a busy line, but still sounds every chord", () => {
    const busy = Array.from({ length: 32 }, (_, i) => i * 2); // running 8ths through all four bars
    for (const style of ["swing", "backbeat", "pocket"] as const) {
      const full = buildComp(style, iiVI, 4, 4);
      const thin = buildComp(style, iiVI, 4, 4, busy);
      expect(thin.length, style).toBeLessThan(full.length);
      for (const [bar, c] of iiVI.entries()) {
        const heard = thin.some(h => h.step >= bar * 16 - 2 && h.step < bar * 16 + 16 && h.pitches.map(midi).map(m => m % 12).includes(third(c.chord)));
        expect(heard, `${style} ${c.chord}`).toBe(true);
      }
    }
    // A line that rests leaves the comp its full rhythm.
    expect(buildComp("swing", iiVI, 4, 4, [0, 16, 32, 48])).toEqual(buildComp("swing", iiVI, 4, 4));
  });

  it("never lets a pass leave out the only hit that sounds a chord", () => {
    const late: Chord[] = [{ chord: "Cmaj7", bar: 1, beat: 1 }, { chord: "Dm7", bar: 2, beat: 2.5 }];
    const hits = buildComp("pocket", late, 2, 4);
    const dm7 = hits.filter(h => h.step >= 20 && h.step <= 23 && h.pitches.map(midi).map(m => m % 12).includes(5));
    expect(dm7.length).toBeGreaterThan(0);
    expect(dm7.some(h => !h.optional)).toBe(true);
  });

  it("has nothing to play without chords", () => {
    expect(buildComp("swing", [], 4, 4)).toEqual([]);
  });
});
