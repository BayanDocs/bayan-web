// The input bridge for browsers without EditContext (Firefox and Safari): a text area that the user never sees, positioned at the caret.
//
// It holds the engine's editable text with its own selection where the engine's is, so that input methods compose with the text around
// them and screen readers read what the caret moves over and what is selected. It never decides anything itself: typed text, deletions,
// replacements and pastes are cancelled (beforeinput, paste) and sent to the engine, which answers with the new text that sync() writes
// back. Composition cannot be cancelled, so it happens in the text area, is forwarded as it goes, and is replaced by the engine's text
// once it ends. The text area does not wrap and is a few pixels wide, so the browser keeps its caret, and with it the input method's
// window, at the engine's caret.
//
// Ranges (engine protocol §14.4). A text area exposes no target ranges: getTargetRanges() of its beforeinput events returns none in
// Chromium, Firefox and WebKit (measured for WEB-005), because they would lie inside the browser's own element. The range of an edit is
// therefore the text area's selection, in UTF-16 code units of the text it mirrors. Typed text goes where the engine's selection is,
// after the text area's selection has been reported if the engine does not have it yet (src/input/edits.ts says why typing carries no
// range). A replacement that the browser announces as one (insertReplacementText) goes with its range, as one input.text with replace,
// and the text area shows its result at once, so that the selection changes the browser reports for it afterwards send nothing. Deletions
// by word keep going to the engine as Ctrl with Backspace or Delete, since the text area gives no range for them.
//
// Selection (§14.4). A selection that the user or an assistive technology makes in the text area while it has focus (selectionchange and
// select, which all three engines fire on it) goes to the engine as input.select, with its direction, unless it is the engine's own;
// sync() writes the engine's selection back. WebKit puts a text area's caret at its start whenever it gains focus, without a
// selectionchange event (measured), so focus writes the engine's selection back at once, before anything could report the start.

import {
  type BridgeOptions,
  type EditableState,
  type InputBridge,
  type InputSink,
  noEditableState,
  originTime,
  placeAt,
  type ScreenGeometry,
} from "./bridge.ts";
import { handleClipboardEvents } from "./clipboard.ts";
import { editMessage, type TextSelection, textWithoutSelection } from "./edits.ts";
import { decideKey } from "./keys.ts";

/** Engine key messages for beforeinput deletions that did not come from a key the bridge already sent (input methods, menus). */
const deletions: Readonly<Record<string, { key: string; ctrl?: boolean; alt?: boolean }>> = {
  deleteContentBackward: { key: "Backspace" },
  deleteContentForward: { key: "Delete" },
  deleteWordBackward: { key: "Backspace", ctrl: true },
  deleteWordForward: { key: "Delete", ctrl: true },
};

export class HiddenElementBridge implements InputBridge {
  readonly kind = "hidden-element";
  readonly element: HTMLTextAreaElement;
  readonly #sink: InputSink;
  readonly #options: BridgeOptions;
  readonly #abort = new AbortController();
  #state: EditableState = noEditableState;
  /**
   * The selection the engine has, or will have once it has handled what the bridge sent, in the text area's text; null while the engine's
   * caret is elsewhere. A selection in the text area that differs from it is the user's, and goes to the engine.
   */
  #engineSelection: TextSelection | null = null;
  #composing = false;
  /** Where the composition began, and the text it began in: the engine's text changes while it shows the composition. */
  #compositionStart = 0;
  #compositionBase = "";
  #lastKeyDown = Number.NEGATIVE_INFINITY;

  constructor(sink: InputSink, options: BridgeOptions) {
    this.#sink = sink;
    this.#options = options;
    const element = document.createElement("textarea");
    element.className = "input-bridge";
    element.rows = 1;
    element.wrap = "off";
    // The engine does proofing (ADR-0022): no browser spell checking, which in Chrome can send the text to a web service, and no
    // autocompletion, autocorrection or capitalization by the browser or the system's keyboard.
    element.spellcheck = false;
    element.autocomplete = "off";
    element.setAttribute("autocorrect", "off");
    element.setAttribute("autocapitalize", "off");
    // For the same reason, no page translation either: the browser's translator would send the document's text to its service.
    element.setAttribute("translate", "no");
    element.dataset["bridge"] = this.kind;
    this.element = element;
    const signal = this.#abort.signal;
    element.addEventListener("keydown", (event) => this.#keydown(event), { signal });
    element.addEventListener("beforeinput", (event) => this.#beforeinput(event), { signal });
    element.addEventListener("input", (event) => this.#input(event as InputEvent), { signal });
    element.addEventListener("compositionstart", (event) => this.#compositionstart(event), { signal });
    element.addEventListener("compositionend", (event) => this.#compositionend(event), { signal });
    element.addEventListener("selectionchange", (event) => this.#reportSelection(event.timeStamp), { signal });
    element.addEventListener("select", (event) => this.#reportSelection(event.timeStamp), { signal });
    handleClipboardEvents(element, sink, (time) => this.#reportSelection(time), signal);
    element.addEventListener("drop", (event) => event.preventDefault(), { signal });
    element.addEventListener(
      "focus",
      () => {
        if (!this.#composing) this.#write();
        this.#sink.focusChanged(true);
      },
      { signal },
    );
    element.addEventListener("blur", () => this.#sink.focusChanged(false), { signal });
  }

  focus(): void {
    this.element.focus({ preventScroll: true });
  }

  sync(state: EditableState): void {
    this.#state = state;
    this.element.setAttribute("aria-label", state.name);
    if (!this.#composing) this.#write();
  }

  restore(): void {
    if (!this.#composing) this.#write();
  }

  place(geometry: ScreenGeometry): void {
    placeAt(this.element, geometry.caret);
  }

  destroy(): void {
    this.#abort.abort();
    this.element.remove();
  }

  /**
   * Writes the engine's text and selection into the text area, unless they are there already (rewriting would disturb screen readers).
   * The selection events this causes find the engine's selection and send nothing.
   */
  #write(): void {
    const { text, caret, anchor } = this.#state;
    if (this.element.value !== text) this.element.value = text;
    if (caret === null) {
      this.#engineSelection = null;
      return;
    }
    const selection = { anchor: anchor ?? caret, focus: caret };
    this.#engineSelection = selection;
    const start = Math.min(selection.anchor, selection.focus);
    const end = Math.max(selection.anchor, selection.focus);
    const direction = selection.focus < selection.anchor ? "backward" : "forward";
    if (
      this.element.selectionStart !== start ||
      this.element.selectionEnd !== end ||
      (start !== end && this.element.selectionDirection !== direction)
    ) {
      this.element.setSelectionRange(start, end, direction);
    }
  }

  /** The text area's selection, with its direction. */
  #selection(): TextSelection {
    const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = this.element;
    return direction === "backward" ? { anchor: end, focus: start } : { anchor: start, focus: end };
  }

  /**
   * Sends the text area's selection to the engine if the engine does not have it: a selection the user or an assistive technology made
   * while the text area had focus. Nothing while an input method composes, which owns the caret then (§14.4).
   */
  #reportSelection(time: number): void {
    const node = this.#state.node;
    const engine = this.#engineSelection;
    if (node === null || engine === null || this.#composing || document.activeElement !== this.element) return;
    const selection = this.#selection();
    if (selection.anchor === engine.anchor && selection.focus === engine.focus) return;
    this.#engineSelection = selection;
    this.#sink.edit(editMessage(node, engine, { kind: "select", ...selection }), time);
  }

  #keydown(event: KeyboardEvent): void {
    this.#lastKeyDown = event.timeStamp;
    const decision = decideKey(event, this.#options.keys());
    if (decision === null) return;
    event.preventDefault();
    // A key acts at the engine's caret or on its selection, which must be the one the user sees.
    this.#reportSelection(event.timeStamp);
    this.#sink.key(decision, event.timeStamp);
  }

  #beforeinput(event: InputEvent): void {
    if (this.#composing || event.isComposing) return;
    const time = originTime(event.timeStamp, this.#lastKeyDown);
    switch (event.inputType) {
      case "insertCompositionText":
      case "deleteCompositionText":
      case "insertFromComposition":
        // Composition is not cancellable; it is forwarded by the composition and input events.
        return;
      case "insertText": {
        const text = event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
        event.preventDefault();
        if (text === "") return;
        // Typed text goes in place of the text area's selection, which the engine has once it is reported: so without a range.
        this.#reportSelection(time);
        this.#edit(text, false, time);
        return;
      }
      case "insertReplacementText": {
        // A replacement, such as an input method's or the system's text replacement, of the range the browser selected for it.
        const text = event.data ?? event.dataTransfer?.getData("text/plain") ?? "";
        event.preventDefault();
        this.#edit(text, true, time);
        return;
      }
      case "insertLineBreak":
      case "insertParagraph":
        event.preventDefault();
        this.#reportSelection(time);
        this.#sink.key({ key: "Enter", code: "", modifiers: {}, repeat: false, composing: false }, time);
        return;
      default: {
        event.preventDefault();
        const deletion = deletions[event.inputType];
        if (deletion !== undefined) {
          this.#reportSelection(time);
          const modifiers = { ctrl: deletion.ctrl === true, alt: deletion.alt === true };
          this.#sink.key({ key: deletion.key, code: "", modifiers, repeat: false, composing: false }, time);
        }
      }
    }
  }

  /**
   * Sends `text` in place of the text area's selection (§14.4): as a replacement of that range, with `replacement`, or else in place of
   * the engine's selection. A replacement shows its result in the text area at once, where the engine's caret will be: after the new
   * text, with nothing selected.
   */
  #edit(text: string, replacement: boolean, time: number): void {
    const node = this.#state.node;
    const engine = this.#engineSelection;
    const { selectionStart: start, selectionEnd: end } = this.element;
    if (node === null || engine === null) {
      // The engine's caret is not in the text the text area holds, as far as the bridge knows (src/input/edits.ts).
      const message = textWithoutSelection(node, { start, end }, text);
      if (message !== null) this.#sink.edit(message, time);
      return;
    }
    this.#sink.edit(editMessage(node, engine, { kind: "replace", start, end, text }, replacement), time);
    if (!replacement) return;
    this.element.setRangeText(text, start, end, "end");
    this.#engineSelection = { anchor: start + text.length, focus: start + text.length };
  }

  #input(event: InputEvent): void {
    if (this.#composing) {
      // The composition's text is what the input method added to the engine's text, starting where the caret was.
      const added = this.element.value.length - this.#compositionBase.length;
      const text = this.element.value.slice(this.#compositionStart, this.#compositionStart + Math.max(0, added));
      const clamp = (offset: number | null) =>
        Math.min(text.length, Math.max(0, (offset ?? 0) - this.#compositionStart));
      const selection = { start: clamp(this.element.selectionStart), end: clamp(this.element.selectionEnd) };
      this.#sink.composition("update", text, selection, event.timeStamp);
      return;
    }
    // Firefox delivers the input event of a finished composition after compositionend, which already sent the text. Anything else that
    // changed the text area without the engine (a browser feature this bridge does not know) is undone: the engine's text is the truth.
    if (event.inputType !== "insertCompositionText") this.#write();
  }

  #compositionstart(event: CompositionEvent): void {
    // The engine composes in place of its selection (§14.4): first the text area's, such as the text an input method reconverts.
    this.#reportSelection(event.timeStamp);
    this.#composing = true;
    this.#compositionStart = this.element.selectionStart;
    this.#compositionBase = this.element.value;
    this.#sink.composition("start", "", null, event.timeStamp);
  }

  #compositionend(event: CompositionEvent): void {
    this.#composing = false;
    this.#sink.composition("end", "", null, event.timeStamp);
    if (event.data !== "") this.#sink.edit({ type: "input.text", payload: { text: event.data } }, event.timeStamp);
    // The text area still shows the committed text, with the caret after it, where the engine's will be; the engine's answer, through
    // sync(), replaces it with the engine's text.
    if (this.#engineSelection !== null) this.#engineSelection = this.#selection();
  }
}
