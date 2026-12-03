import { describe, expect, it } from "vitest";
import { editMessage, isSelection, textWithoutSelection } from "../../src/input/edits.ts";

// The messages the input bridges send for a platform's edit of the mirrored text (src/input/edits.ts, engine protocol §14.4). The shell
// cases of text-input.json run against editMessage in conformance.test.ts; these tests cover the rule that goes beyond them: text that
// replaces exactly the engine's selection goes without a range, and a deletion always goes with its range.

const caret = (offset: number) => ({ anchor: offset, focus: offset });

describe("edits of the mirrored text", () => {
  it("send typing at the engine's caret, or over its selection in either direction, without a range", () => {
    expect(editMessage(5, caret(3), { kind: "replace", start: 3, end: 3, text: "x" })).toEqual({
      type: "input.text",
      payload: { text: "x" },
    });
    expect(editMessage(5, { anchor: 4, focus: 1 }, { kind: "replace", start: 1, end: 4, text: "x" })).toEqual({
      type: "input.text",
      payload: { text: "x" },
    });
    expect(editMessage(5, caret(2), { kind: "insert", offset: 2, text: "😀" })).toEqual({
      type: "input.text",
      payload: { text: "😀" },
    });
  });

  it("send a deletion with its range, also one of exactly the engine's selection, which empty text without a range would not delete", () => {
    expect(editMessage(5, { anchor: 1, focus: 4 }, { kind: "delete", start: 1, end: 4 })).toEqual({
      type: "input.text",
      payload: { text: "", replace: { node: 5, start: 1, end: 4 } },
    });
    expect(editMessage(5, { anchor: 4, focus: 1 }, { kind: "replace", start: 1, end: 4, text: "" })).toEqual({
      type: "input.text",
      payload: { text: "", replace: { node: 5, start: 1, end: 4 } },
    });
  });

  it("send any other range with replace, in UTF-16 code units, unchanged", () => {
    expect(editMessage(5, caret(4), { kind: "replace", start: 1, end: 3, text: "x" })).toEqual({
      type: "input.text",
      payload: { text: "x", replace: { node: 5, start: 1, end: 3 } },
    });
    // A range that only starts or ends at the caret is not the selection.
    expect(editMessage(5, caret(3), { kind: "replace", start: 1, end: 3, text: "" })).toEqual({
      type: "input.text",
      payload: { text: "", replace: { node: 5, start: 1, end: 3 } },
    });
    expect(editMessage(5, { anchor: 1, focus: 4 }, { kind: "replace", start: 1, end: 3, text: "y" })).toEqual({
      type: "input.text",
      payload: { text: "y", replace: { node: 5, start: 1, end: 3 } },
    });
  });

  it("send a replacement's range even where it is the engine's selection, when the bridge asks", () => {
    expect(editMessage(5, { anchor: 1, focus: 4 }, { kind: "replace", start: 1, end: 4, text: "x" }, true)).toEqual({
      type: "input.text",
      payload: { text: "x", replace: { node: 5, start: 1, end: 4 } },
    });
  });

  it("count a range relative to the caret from the selection's focus", () => {
    expect(
      editMessage(5, { anchor: 6, focus: 4 }, { kind: "replace-from-caret", from: -2, length: 2, text: "x" }),
    ).toEqual({
      type: "input.text",
      payload: { text: "x", replace: { node: 5, start: 2, end: 4 } },
    });
  });

  it("send a selection with its direction, and a caret as a selection with equal ends", () => {
    expect(editMessage(5, caret(0), { kind: "select", anchor: 4, focus: 1 })).toEqual({
      type: "input.select",
      payload: { anchor: { node: 5, offset: 4 }, focus: { node: 5, offset: 1 } },
    });
    expect(editMessage(5, caret(0), { kind: "caret", offset: 2 })).toEqual({
      type: "input.select",
      payload: { anchor: { node: 5, offset: 2 }, focus: { node: 5, offset: 2 } },
    });
  });

  it("send typed text to the engine's caret without a range where the bridge knows no selection of the engine in the text", () => {
    expect(textWithoutSelection(5, { start: 2, end: 2 }, "x")).toEqual({ type: "input.text", payload: { text: "x" } });
    expect(textWithoutSelection(null, { start: 0, end: 0 }, "x")).toEqual({
      type: "input.text",
      payload: { text: "x" },
    });
    // A range that replaces text still goes with it, in the node's text; without a node, or with nothing to insert, nothing goes.
    expect(textWithoutSelection(5, { start: 1, end: 3 }, "")).toEqual({
      type: "input.text",
      payload: { text: "", replace: { node: 5, start: 1, end: 3 } },
    });
    expect(textWithoutSelection(null, { start: 1, end: 3 }, "x")).toBeNull();
    expect(textWithoutSelection(5, { start: 2, end: 2 }, "")).toBeNull();
  });

  it("tell a selection from a range, whichever the selection's direction", () => {
    expect(isSelection({ start: 1, end: 4 }, { anchor: 4, focus: 1 })).toBe(true);
    expect(isSelection({ start: 1, end: 4 }, { anchor: 1, focus: 4 })).toBe(true);
    expect(isSelection({ start: 2, end: 2 }, caret(2))).toBe(true);
    expect(isSelection({ start: 1, end: 3 }, { anchor: 1, focus: 4 })).toBe(false);
  });
});
