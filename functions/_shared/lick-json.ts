import { notesToAbc } from "../../src/sequencer/grid";
import { extractJSON } from "./parse";
import { checkLick } from "./validate";

/** The answer in a Messages API reply: its text block (a thinking block comes first). */
export function replyText(content: { type: string; text?: string }[]): string {
  return content.find((block) => block.type === "text")?.text ?? "";
}

/** A lick as the model wrote it: nothing here is trusted until checkLick has passed it. */
export type GeneratedLick = Record<string, unknown> & { notes: { pitch: string; duration: string }[] };

/**
 * Parse a generated lick. A model writes the melody twice, as `notes` and as
 * ABC, and the two often disagree. The app plays and draws the notes, so when
 * the lick does not pass as written its ABC is redrawn from them. A lick whose
 * notes are wrong too comes back for checkLick to reject.
 */
export function parseLickJSON(text: string, bars: number): GeneratedLick {
  const lick: unknown = JSON.parse(extractJSON(text));
  if (!lick || typeof lick !== "object" || Array.isArray(lick)) throw new Error("Generated lick is not an object");
  const l = lick as GeneratedLick;
  const asWritten = checkLick(l, bars);
  if (asWritten.fatal.length === 0 && asWritten.strict.length === 0) return l;
  try {
    const abc = notesToAbc(l.notes, {
      key: l.key as string, timeSignature: l.timeSignature as string, bars, chords: l.chords as never,
    });
    return { ...l, abc };
  } catch {
    return l;
  }
}
