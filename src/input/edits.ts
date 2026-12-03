// The message the shell sends for a platform's edit of the editable text that the input bridges mirror (engine protocol §14.4): a range
// that the browser replaces, deletes or inserts into becomes input.text with `replace`, and a selection or a caret position that the user
// or an assistive technology makes becomes input.select. Offsets are UTF-16 code units of the mirrored text, which is the node's text as
// the engine last sent it, so the browser's offsets pass on unchanged. Pure functions without browser APIs, so that the unit tests run
// the shell cases of the conformance vectors in text-input.json (§15) against them (tests/unit/conformance.test.ts).
//
// One rule goes beyond the vectors. Text that replaces exactly the selection that the engine has, as the bridge knows it, is sent without
// `replace`: input.text then replaces the engine's selection, or inserts at its caret when nothing is selected (§14.4). That is how typing
// reaches the engine. A browser reports typed text against the text it shows, and while the engine's answer to one key is on its way, the
// next key's range would be counted in text that does not yet hold the first; without a range, the engine inserts each at its own caret,
// in order. A deletion always carries its range, also one of exactly the engine's selection, because input.text without a range changes
// nothing when its text is empty (§14.4). A range that differs from the engine's selection, which input methods, autocorrection and
// assistive technologies give, goes with `replace`, so it changes exactly that range.

import type { InputSelect, InputText, TextRange } from "../engine/protocol.ts";

/** A selection in the mirrored text: the anchor, the end that stays when it is extended, and the focus, where the caret is. */
export interface TextSelection {
  readonly anchor: number;
  readonly focus: number;
}

/** What the platform asks for, in UTF-16 code units of the mirrored text: the conformance vectors' PlatformEdit (§15). */
export type PlatformEdit =
  /** A range that `text` replaces: an EditContext's update range, or the target of a beforeinput event. */
  | { readonly kind: "replace"; readonly start: number; readonly end: number; readonly text: string }
  /** A range relative to the caret, `from` code units after it (before it when negative) and `length` long, as Qt gives it. */
  | { readonly kind: "replace-from-caret"; readonly from: number; readonly length: number; readonly text: string }
  /** An offset at which `text` is inserted. */
  | { readonly kind: "insert"; readonly offset: number; readonly text: string }
  /** A range that is deleted. */
  | { readonly kind: "delete"; readonly start: number; readonly end: number }
  /** A selection, with its direction. */
  | { readonly kind: "select"; readonly anchor: number; readonly focus: number }
  /** A caret position. */
  | { readonly kind: "caret"; readonly offset: number };

/** A message for an edit, without the payload's doc_id, which the sender adds (§4). */
export type EditMessage =
  | { readonly type: "input.text"; readonly payload: Omit<InputText, "doc_id"> }
  | { readonly type: "input.select"; readonly payload: Omit<InputSelect, "doc_id"> };

/**
 * The message for `text` in place of `range` where the bridge knows no selection of the engine in the mirrored text, because the engine's
 * caret is elsewhere or there is no editable node (`node` null): text that replaces nothing goes to the engine's caret without a range, as
 * typed text did before ranges existed; a range that replaces text goes with `replace`, in the node's text, and nothing without a node.
 */
export function textWithoutSelection(node: number | null, range: TextRange, text: string): EditMessage | null {
  if (range.start === range.end) return text === "" ? null : { type: "input.text", payload: { text } };
  if (node === null) return null;
  return { type: "input.text", payload: { text, replace: { node, start: range.start, end: range.end } } };
}

/** Whether a range is exactly a selection, whichever its direction. */
export function isSelection(range: TextRange, selection: TextSelection): boolean {
  return (
    range.start === Math.min(selection.anchor, selection.focus) &&
    range.end === Math.max(selection.anchor, selection.focus)
  );
}

/**
 * The message for a platform's edit of the text of node `node`, in which the engine's selection is `selection` (§14.4). With `keepRange`,
 * every range goes with `replace`, also one that is the engine's selection: for a replacement that the browser announces as one, whose
 * range the bridge cannot tell from a selection the browser has just made.
 */
export function editMessage(
  node: number,
  selection: TextSelection,
  edit: PlatformEdit,
  keepRange = false,
): EditMessage {
  // Only typing goes without a range: empty text without one would change nothing.
  const text = (range: TextRange, value: string): EditMessage =>
    !keepRange && value !== "" && isSelection(range, selection)
      ? { type: "input.text", payload: { text: value } }
      : { type: "input.text", payload: { text: value, replace: { node, start: range.start, end: range.end } } };
  const select = (anchor: number, focus: number): EditMessage => ({
    type: "input.select",
    payload: { anchor: { node, offset: anchor }, focus: { node, offset: focus } },
  });
  switch (edit.kind) {
    case "replace":
      return text({ start: edit.start, end: edit.end }, edit.text);
    case "replace-from-caret": {
      // Relative to the caret, the selection's focus (Qt's form; browsers give absolute ranges). A range that starts before the text
      // is the engine's to refuse.
      const start = selection.focus + edit.from;
      return text({ start, end: start + edit.length }, edit.text);
    }
    case "insert":
      return text({ start: edit.offset, end: edit.offset }, edit.text);
    case "delete":
      return text({ start: edit.start, end: edit.end }, "");
    case "select":
      return select(edit.anchor, edit.focus);
    case "caret":
      return select(edit.offset, edit.offset);
  }
}
