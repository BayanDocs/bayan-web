import { describe, expect, it } from "vitest";
import { lineBreaks, textGroups } from "../../src/a11y/text.ts";

// A node's text as the mirror shows it (src/a11y/text.ts, engine protocol §14.7 item 2): runs in another language or direction as groups
// of their own, and line breaks where the engine starts a line, but never inside a word. tests/e2e/a11y.spec.ts checks the elements.

describe("line breaks", () => {
  it("go where a line starts after white space, a line feed included", () => {
    expect(lineBreaks("one two three", [0, 4, 8])).toEqual([4, 8]);
    expect(lineBreaks("A\n\nB", [0, 2, 3])).toEqual([2, 3]);
    expect(lineBreaks("مرحبا بالعالم", [0, 6])).toEqual([6]);
  });

  it("never go inside a word: one broken by hyphenation, one too long for its line, or text without spaces", () => {
    expect(lineBreaks("hyphenation", [0, 6])).toEqual([]);
    expect(lineBreaks("well-known", [0, 5])).toEqual([]);
    expect(lineBreaks("日本語の文章です", [0, 4])).toEqual([]);
  });

  it("never go before the first line, nor beyond the text", () => {
    expect(lineBreaks("abc", [0])).toEqual([]);
    expect(lineBreaks("ab ", [0, 3])).toEqual([3]);
    expect(lineBreaks("ab ", [0, 4])).toEqual([]);
  });
});

describe("text groups", () => {
  it("put each run in a group of its own, between the node's own text", () => {
    const text = "هذه عبارة Hello, world بالإنجليزية";
    const run = { start: 10, end: 22, lang: "en", dir: "ltr" as const };
    expect(textGroups(text, [run], [])).toEqual([
      { run: null, pieces: ["هذه عبارة "] },
      { run, pieces: ["Hello, world"] },
      { run: null, pieces: [" بالإنجليزية"] },
    ]);
  });

  it("break lines where the breaks say, inside a run too, a break at a run's start going into the run", () => {
    const text = "aa bb cc dd";
    const run = { start: 3, end: 8, lang: "fr" };
    expect(textGroups(text, [run], [3, 6, 9])).toEqual([
      { run: null, pieces: ["aa "] },
      { run, pieces: [null, "bb ", null, "cc"] },
      { run: null, pieces: [" ", null, "dd"] },
    ]);
  });

  it("make no group of no text, and give a text without runs or breaks whole", () => {
    expect(textGroups("", [], [])).toEqual([]);
    expect(textGroups("plain", [], [])).toEqual([{ run: null, pieces: ["plain"] }]);
    const run = { start: 0, end: 5, dir: "rtl" as const };
    expect(textGroups("whole", [run], [])).toEqual([{ run, pieces: ["whole"] }]);
  });

  it("keep every code unit, characters outside the Basic Multilingual Plane included", () => {
    const text = "a😀 b😀";
    const groups = textGroups(text, [{ start: 1, end: 3, lang: "und" }], lineBreaks(text, [0, 4]));
    expect(groups.flatMap((group) => group.pieces.filter((piece) => piece !== null)).join("")).toBe(text);
    expect(groups).toEqual([
      { run: null, pieces: ["a"] },
      { run: { start: 1, end: 3, lang: "und" }, pieces: ["😀"] },
      { run: null, pieces: [" ", null, "b😀"] },
    ]);
  });
});
