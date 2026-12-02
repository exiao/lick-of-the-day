import { describe, expect, it } from "vitest";
import { parseLickJSON, replyText } from "./lick-json";
import { checkLick } from "./validate";
import { FALLBACK_LICK } from "./fallback";
import { SOUL_LICKS } from "../../src/utils/soul-licks";
import { CURATED_LICKS } from "../../src/utils/curated-licks";

const issues = (lick: unknown, bars = 4) => {
  const found = checkLick(lick, bars);
  return [...found.fatal, ...found.strict];
};

describe("parseLickJSON", () => {
  it("accepts a lick whose notes are right but whose ABC disagrees with them", () => {
    // What models get wrong most often: the ABC drops a note the notes array has.
    const wrongAbc = { ...FALLBACK_LICK, abc: FALLBACK_LICK.abc.replace(/\|[^|]*\|\s*$/, "|z8|") };
    expect(issues(wrongAbc)).not.toEqual([]);
    expect(issues(parseLickJSON("```json\n" + JSON.stringify(wrongAbc) + "\n```", 4))).toEqual([]);
  });

  it("still rejects notes that do not fill the bars", () => {
    const short = { ...FALLBACK_LICK, notes: FALLBACK_LICK.notes.slice(1) };
    expect(issues(parseLickJSON(JSON.stringify(short), 4)).join("; ")).toMatch(/notes last .* beats/);
  });

  it("leaves a lick that is already valid exactly as written", () => {
    expect(parseLickJSON(JSON.stringify(FALLBACK_LICK), 4)).toEqual(FALLBACK_LICK);
  });

  it("can redraw every shipped lick from its notes", () => {
    for (const { lick } of [...SOUL_LICKS, ...CURATED_LICKS]) {
      const redrawn = parseLickJSON(JSON.stringify({ ...lick, abc: "X:1\nK:C\nz8|" }), lick.bars);
      expect(issues(redrawn, lick.bars), lick.id).toEqual([]);
    }
  });

  it("returns an undrawable lick as written, for checkLick to reject", () => {
    const bad = { ...FALLBACK_LICK, notes: [{ pitch: "H9", duration: "4n" }] };
    expect(parseLickJSON(JSON.stringify(bad), 4).abc).toBe(FALLBACK_LICK.abc);
    expect(() => parseLickJSON("[]", 4)).toThrow();
  });
});

describe("replyText", () => {
  it("reads the text block that follows a thinking block", () => {
    expect(replyText([{ type: "thinking" }, { type: "text", text: "{}" }])).toBe("{}");
    expect(replyText([{ type: "thinking" }])).toBe("");
  });
});
