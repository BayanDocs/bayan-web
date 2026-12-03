// The text of an accessibility node as the mirror shows it (engine protocol §14.7 item 2): the parts of the text whose language or
// direction differs from the node's (`runs`) as spans with `lang` and `dir`, so that screen readers choose the voice and braille displays
// the order, and a line break where the engine's layout starts a line (`line_starts`), so that reading line by line follows the engine's
// lines rather than whatever lines the browser would make of the invisible mirror.
//
// A break must not change the words a screen reader reads (WEB-005). A line that starts after white space, where nearly every line of
// Latin, Arabic or Cyrillic text starts, gets a break: the white space still separates the words around it. A line that starts inside a
// word gets none, because a break there would split the word in two for the screen reader: one broken by hyphenation, a word too long for
// its line, or text without spaces between its words, such as Chinese or Japanese. Such lines run on into the next in the mirror (a
// follow-up for CORE-128 and WEB-102, which decide how platforms need them).
//
// Pure functions without browser APIs, for the unit tests; src/a11y/mirror.ts builds the elements. The tree's checks (src/a11y/tree.ts)
// have made sure that runs are in order, do not overlap, are not empty and lie within the text, and that line starts increase from 0,
// with every offset between characters.

import type { TextRun } from "../engine/protocol.ts";

/** A part of a node's text: in a run of another language or direction, or not, as text with line breaks. */
export interface TextGroup {
  /** The run the text belongs to, or null for text in the node's own language and direction. */
  readonly run: TextRun | null;
  /** The text in pieces, in order, with null where a line break goes. */
  readonly pieces: readonly (string | null)[];
}

/** The offsets at which the mirror breaks the text's lines: the line starts other than 0 that follow white space. */
export function lineBreaks(text: string, lineStarts: readonly number[]): number[] {
  const breaks: number[] = [];
  for (const start of lineStarts) {
    if (start > 0 && start <= text.length && /\s/u.test(text.charAt(start - 1))) breaks.push(start);
  }
  return breaks;
}

/** The node's text in groups, each run its own group, with a line break before each offset of `breaks` (lineBreaks()). */
export function textGroups(text: string, runs: readonly TextRun[], breaks: readonly number[]): TextGroup[] {
  const groups: TextGroup[] = [];
  let next = 0;
  // The text from `from` to `to`, with a break before each break offset in that range that the groups so far have not placed. A break
  // at a run's start goes into the run's group, before its text.
  const group = (run: TextRun | null, from: number, to: number) => {
    const pieces: (string | null)[] = [];
    let at = from;
    while (next < breaks.length && (breaks[next] as number) < to) {
      const point = breaks[next] as number;
      next += 1;
      if (point < at) continue;
      if (point > at) pieces.push(text.slice(at, point));
      pieces.push(null);
      at = point;
    }
    if (to > at) pieces.push(text.slice(at, to));
    if (pieces.length > 0) groups.push({ run, pieces });
  };
  let at = 0;
  for (const run of runs) {
    group(null, at, run.start);
    group(run, run.start, run.end);
    at = run.end;
  }
  group(null, at, text.length);
  return groups;
}
