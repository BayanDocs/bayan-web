import { describe, expect, it } from "vitest";
import { checkTree } from "../../src/a11y/tree.ts";

// The checks of accessibility trees (src/a11y/tree.ts, engine protocol §6.6, §14.7 item 1). The conformance vectors of a11y-limits.json
// run against them in conformance.test.ts; these tests cover the fields of nodes and what the vectors leave out.

const node = (id: number, fields: Record<string, unknown> = {}) => ({ id, role: "paragraph", ...fields });

describe("accessibility trees", () => {
  it("accept the nodes of §6.6, and list their identifiers in reading order", () => {
    const tree = {
      ...node(1, { role: "document", name: "Doc", lang: "en" }),
      children: [
        node(2, { role: "heading", level: 2, text: "Title" }),
        node(3, {
          text: "ab",
          editable: true,
          bounds: { page: 0, rect: { x: 0, y: 0, width: 10, height: 10 } },
          chars: [
            { start: 0, end: 1, rect: { x: 0, y: 0, width: 5, height: 10 } },
            { start: 1, end: 2, rect: { x: 5, y: 0, width: 5, height: 10 } },
          ],
          children: [node(4, { text: null, name: null, level: null })],
        }),
      ],
    };
    expect(checkTree(tree, 1)).toEqual({ ids: [1, 2, 3, 4], height: 3, gaps: [] });
  });

  it("refuse fields of the wrong type or beyond their range", () => {
    const refused: Record<string, unknown>[] = [
      { id: 0 },
      { id: 2 ** 53 },
      { id: "2" },
      { role: 7 },
      { level: 0 },
      { level: 10 },
      { text: 5 },
      { editable: "yes" },
      { bounds: { page: -1, rect: { x: 0, y: 0, width: 1, height: 1 } } },
      { children: {} },
      { child_count: -1 },
      { children_start: 1.5 },
      // A character box beyond the node's text, an empty one, and one without text.
      { text: "a", chars: [{ start: 0, end: 2, rect: { x: 0, y: 0, width: 1, height: 1 } }] },
      { text: "a", chars: [{ start: 0, end: 0, rect: { x: 0, y: 0, width: 1, height: 1 } }] },
      { chars: [{ start: 0, end: 1, rect: { x: 0, y: 0, width: 1, height: 1 } }] },
    ];
    for (const fields of refused) {
      expect(
        checkTree({ ...node(1, { role: "document" }), children: [node(2, fields)] }, 1),
        JSON.stringify(fields),
      ).toBe(null);
    }
    expect(checkTree("not a node", 1)).toBeNull();
    expect(checkTree([node(1)], 1)).toBeNull();
    // A hole in a sparse array reads as undefined, which is neither a node nor a character box.
    const sparse = (...entries: unknown[]): unknown[] => {
      const array = [...entries];
      array.length = entries.length + 1;
      return array;
    };
    expect(checkTree({ ...node(1, { role: "document" }), children: sparse(node(2)) }, 1)).toBeNull();
    const box = { start: 0, end: 1, rect: { x: 0, y: 0, width: 1, height: 1 } };
    expect(
      checkTree({ ...node(1, { role: "document" }), children: [node(2, { text: "a", chars: [box] })] }, 1),
    ).not.toBeNull();
    expect(
      checkTree({ ...node(1, { role: "document" }), children: [node(2, { text: "a", chars: sparse(box) })] }, 1),
    ).toBeNull();
  });

  it("accept language, direction, runs and line starts on nodes (§14.7 item 2), and refuse them malformed", () => {
    // The mock document's Arabic paragraph, with its English run, and a text with a character outside the Basic Multilingual Plane.
    const arabic = "هذه عبارة Hello, world بالإنجليزية";
    const accepted: Record<string, unknown>[] = [
      {
        text: arabic,
        lang: "ar",
        dir: "rtl",
        runs: [{ start: 10, end: 22, lang: "en", dir: "ltr" }],
        line_starts: [0, 23],
      },
      { text: "a😀b", line_starts: [0, 3], runs: [{ start: 1, end: 3, dir: "rtl" }] },
      { lang: "zh-Hant-TW", dir: "ltr", line_starts: [0] },
      { text: "", line_starts: [0], runs: [] },
      { text: "ab", lang: null, dir: null, runs: null, line_starts: null },
      {
        text: "ab",
        lang: "x-private-use",
        runs: [
          { start: 0, end: 1, lang: "en-GB" },
          { start: 1, end: 2, lang: "fr" },
        ],
      },
    ];
    for (const fields of accepted) {
      expect(
        checkTree({ ...node(1, { role: "document" }), children: [node(2, fields)] }, 1),
        JSON.stringify(fields),
      ).not.toBeNull();
    }
    const refused: Record<string, unknown>[] = [
      { lang: "" },
      { lang: "en_US" },
      { lang: "en US" },
      { lang: "-en" },
      { lang: "en-" },
      { lang: "abcdefghi" },
      { lang: 1 },
      { dir: "auto" },
      { dir: "RTL" },
      // Line starts begin with 0, increase, lie within the text and never inside a surrogate pair.
      { text: "abc", line_starts: [] },
      { text: "abc", line_starts: [1] },
      { text: "abc", line_starts: [0, 2, 2] },
      { text: "abc", line_starts: [0, 2, 1] },
      { text: "abc", line_starts: [0, 4] },
      { text: "a😀b", line_starts: [0, 2] },
      { text: "abc", line_starts: [0, 1.5] },
      { text: "abc", line_starts: "0" },
      // Runs are in order, do not overlap, are not empty, end between characters and carry a language or a direction.
      {
        text: "abcd",
        runs: [
          { start: 2, end: 3, lang: "en" },
          { start: 0, end: 1, lang: "en" },
        ],
      },
      {
        text: "abcd",
        runs: [
          { start: 0, end: 2, lang: "en" },
          { start: 1, end: 3, lang: "fr" },
        ],
      },
      { text: "abcd", runs: [{ start: 1, end: 1, lang: "en" }] },
      { text: "abcd", runs: [{ start: 2, end: 1, lang: "en" }] },
      { text: "abcd", runs: [{ start: 0, end: 5, lang: "en" }] },
      { text: "a😀b", runs: [{ start: 0, end: 2, lang: "en" }] },
      { text: "a😀b", runs: [{ start: 2, end: 4, lang: "en" }] },
      { text: "abcd", runs: [{ start: 0, end: 1 }] },
      { text: "abcd", runs: [{ start: 0, end: 1, lang: "en_US" }] },
      { text: "abcd", runs: [{ start: 0, end: 1, dir: "up" }] },
      { text: "abcd", runs: [{ start: "0", end: 1, lang: "en" }] },
      { text: "abcd", runs: {} },
    ];
    for (const fields of refused) {
      expect(
        checkTree({ ...node(1, { role: "document" }), children: [node(2, fields)] }, 1),
        JSON.stringify(fields),
      ).toBeNull();
    }
  });

  it("refuse an identifier that appears twice, which would put one node in two places", () => {
    expect(checkTree({ ...node(1), children: [node(2), node(2)] }, 1)).toBeNull();
    expect(checkTree({ ...node(1), children: [node(1)] }, 1)).toBeNull();
  });

  it("refuse a root level outside the tree's 64 levels", () => {
    expect(checkTree(node(1), 0)).toBeNull();
    expect(checkTree(node(1), 65)).toBeNull();
    expect(checkTree(node(1), 64)).not.toBeNull();
  });

  it("list the gaps of a node that holds a run of its children, and of one inside it", () => {
    const tree = {
      ...node(1),
      child_count: 10,
      children_start: 4,
      children: [node(2, { child_count: 3 }), node(3)],
    };
    expect(checkTree(tree, 1)?.gaps).toEqual([
      { node: 1, start: 0, count: 4 },
      { node: 1, start: 6, count: 4 },
      { node: 2, start: 0, count: 3 },
    ]);
    // A node that holds all of its children, with or without the two fields, lacks nothing.
    expect(checkTree({ ...node(1), child_count: 2, children: [node(2), node(3)] }, 1)?.gaps).toEqual([]);
  });
});
