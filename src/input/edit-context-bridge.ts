// The input bridge for browsers with EditContext (Chromium): the editing surface is an element the app draws itself, and the browser
// reports text input and input-method composition as events instead of editing the element (https://w3c.github.io/edit-context/).
//
// The element holds the engine's editable text as plain DOM text, with the DOM selection at the engine's selection, which is what screen
// readers read; the EditContext holds the same text and selection, which is what input methods compose with. The bridge tells the
// EditContext where the control, the caret and each character are on screen, so the input method's window appears at the caret. Keys
// that edit or move are taken at keydown, before EditContext would apply them to its own copy of the text, and sent to the engine.
//
// Ranges (engine protocol §14.4). The browser applies each update to the EditContext's text and selection itself and then reports it,
// so the EditContext's text runs ahead of the engine's answers, and each update's range counts code units of the text as the engine will
// have it once it has handled the updates before. An update of exactly the selection the EditContext had, which is typing, goes without
// a range, in place of the engine's selection; any other range, such as an input method's or an assistive technology's replacement or
// deletion near the caret, goes as input.text with replace (src/input/edits.ts). A composition's first update tells what the composition
// replaces: where an input method reconverts text that is not selected, that range is selected first, because the engine composes in
// place of its selection; so the composition's start waits for its first update.
//
// Selection (§14.4). A selection that the user or an assistive technology makes in the element while it has focus (the DOM selection,
// reported by selectionchange) goes to the engine as input.select, with its direction, unless it is the engine's own; sync() writes the
// engine's selection into the DOM selection and the EditContext. Chromium collapses the DOM selection at the element's start when it
// gains focus (measured), so focus writes the engine's selection back at once, before the selectionchange event that follows is read.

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
import { editMessage, isSelection, type TextSelection, textWithoutSelection } from "./edits.ts";
import { decideKey } from "./keys.ts";

export class EditContextBridge implements InputBridge {
  readonly kind = "edit-context";
  readonly element: HTMLDivElement;
  readonly #context: EditContext;
  readonly #text: Text;
  readonly #sink: InputSink;
  readonly #options: BridgeOptions;
  readonly #abort = new AbortController();
  #state: EditableState = noEditableState;
  #geometry: ScreenGeometry | undefined;
  /**
   * The EditContext's selection before its next update: the engine's selection as sync() wrote it, or where the browser's last update
   * left it, which is where the engine's will be once it has handled what the bridge sent; null while the engine's caret is elsewhere.
   */
  #selection: TextSelection | null = null;
  /**
   * The selection the bridge last put into the DOM: the engine's, or one the user made and the bridge reported. The DOM selection moves
   * only when the engine answers, while #selection runs ahead with each update, so a user's selection is one that differs from this.
   */
  #shown: TextSelection | null = null;
  #composing = false;
  /** Whether the composition's start has been sent: it waits for the composition's first update, which says what it replaces. */
  #compositionSent = false;
  #compositionText = "";
  #lastKeyDown = Number.NEGATIVE_INFINITY;

  constructor(sink: InputSink, options: BridgeOptions) {
    this.#sink = sink;
    this.#options = options;
    const element = document.createElement("div");
    element.className = "input-bridge";
    element.setAttribute("role", "textbox");
    element.setAttribute("aria-multiline", "true");
    element.tabIndex = 0;
    // The engine does proofing (ADR-0022): no browser spell checking, which in Chrome can send the text to a web service, and no
    // autocorrection or capitalization by the browser or the system's keyboard.
    element.spellcheck = false;
    element.setAttribute("autocorrect", "off");
    element.setAttribute("autocapitalize", "off");
    // For the same reason, no page translation either: the browser's translator would send the document's text to its service.
    element.setAttribute("translate", "no");
    element.dataset["bridge"] = this.kind;
    this.#text = document.createTextNode("");
    element.append(this.#text);
    this.#context = new EditContext();
    element.editContext = this.#context;
    this.element = element;

    const signal = this.#abort.signal;
    const context = this.#context;
    context.addEventListener("textupdate", (event) => this.#textupdate(event), { signal });
    context.addEventListener("compositionstart", () => this.#compositionstart(), { signal });
    context.addEventListener("compositionend", (event) => this.#compositionend(event), { signal });
    context.addEventListener(
      "characterboundsupdate",
      (event) => this.#characterBounds(event.rangeStart, event.rangeEnd),
      {
        signal,
      },
    );
    element.addEventListener("keydown", (event) => this.#keydown(event), { signal });
    document.addEventListener("selectionchange", (event) => this.#reportSelection(event.timeStamp), { signal });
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
    this.#geometry = geometry;
    placeAt(this.element, geometry.caret);
    this.#context.updateControlBounds(geometry.control);
    if (geometry.caret !== null) this.#context.updateSelectionBounds(geometry.caret);
  }

  destroy(): void {
    this.#abort.abort();
    this.element.editContext = null;
    this.element.remove();
  }

  /**
   * Writes the engine's text and selection into the element's text, the EditContext and, while the element has focus, the DOM selection
   * (moving it otherwise would take the selection from wherever the user has it). The selectionchange this causes finds the engine's
   * selection and sends nothing.
   */
  #write(): void {
    const { text, caret, anchor } = this.#state;
    if (this.#text.data !== text) this.#text.data = text;
    const context = this.#context;
    if (context.text !== text) context.updateText(0, context.text.length, text);
    if (caret === null) {
      this.#selection = null;
      this.#shown = null;
      return;
    }
    const length = this.#text.length;
    const selection = { anchor: Math.min(anchor ?? caret, length), focus: Math.min(caret, length) };
    this.#selection = selection;
    this.#shown = selection;
    context.updateSelection(Math.min(selection.anchor, selection.focus), Math.max(selection.anchor, selection.focus));
    if (document.activeElement === this.element) {
      const dom = document.getSelection();
      const current = this.#domSelection();
      if (dom !== null && (current?.anchor !== selection.anchor || current?.focus !== selection.focus)) {
        dom.setBaseAndExtent(this.#text, selection.anchor, this.#text, selection.focus);
      }
    }
  }

  /** The DOM selection as offsets into the element's text, or null where it is not inside the element. */
  #domSelection(): TextSelection | null {
    const selection = document.getSelection();
    if (selection === null || selection.anchorNode === null || selection.focusNode === null) return null;
    const offset = (node: Node, at: number): number | null => {
      if (node === this.#text) return Math.min(at, this.#text.length);
      // A position between the element's children: before its text, or after it.
      if (node === this.element) return at === 0 ? 0 : this.#text.length;
      return null;
    };
    const anchor = offset(selection.anchorNode, selection.anchorOffset);
    const focus = offset(selection.focusNode, selection.focusOffset);
    return anchor === null || focus === null ? null : { anchor, focus };
  }

  /**
   * Sends the DOM selection in the element to the engine if the bridge did not put it there: a selection the user or an assistive
   * technology made while the element had focus. Nothing while an input method composes, which owns the caret then (§14.4).
   */
  #reportSelection(time: number): void {
    const node = this.#state.node;
    const shown = this.#shown;
    if (node === null || shown === null || this.#composing || document.activeElement !== this.element) return;
    const selection = this.#domSelection();
    if (selection === null || (selection.anchor === shown.anchor && selection.focus === shown.focus)) return;
    this.#selection = selection;
    this.#shown = selection;
    this.#context.updateSelection(
      Math.min(selection.anchor, selection.focus),
      Math.max(selection.anchor, selection.focus),
    );
    this.#sink.edit(editMessage(node, shown, { kind: "select", ...selection }), time);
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

  #textupdate(event: TextUpdateEvent): void {
    const time = originTime(event.timeStamp, this.#lastKeyDown);
    const node = this.#state.node;
    const before = this.#selection;
    const range = { start: event.updateRangeStart, end: event.updateRangeEnd };
    // The browser has applied the update already: the EditContext's selection is where it leaves it.
    if (before !== null) this.#selection = { anchor: event.selectionStart, focus: event.selectionEnd };
    if (this.#composing) {
      if (!this.#compositionSent) {
        // The engine composes in place of its selection: a range the input method reconverts is selected first.
        if (node !== null && before !== null && !isSelection(range, before)) {
          this.#sink.edit(editMessage(node, before, { kind: "select", anchor: range.start, focus: range.end }), time);
        }
        this.#sink.composition("start", "", null, time);
        this.#compositionSent = true;
      }
      // During a composition each update replaces the composition's text; the selection is the input method's caret inside it.
      this.#compositionText = event.text;
      const clamp = (offset: number) => Math.min(event.text.length, Math.max(0, offset - event.updateRangeStart));
      const selection = { start: clamp(event.selectionStart), end: clamp(event.selectionEnd) };
      this.#sink.composition("update", event.text, selection, time);
      return;
    }
    // Committed text, or a deletion (an update with no text): in place of the engine's selection, or of another range.
    if (event.text === "" && range.start === range.end) return;
    const message =
      node === null || before === null
        ? textWithoutSelection(node, range, event.text)
        : editMessage(node, before, { kind: "replace", start: range.start, end: range.end, text: event.text });
    if (message !== null) this.#sink.edit(message, time);
  }

  #compositionstart(): void {
    this.#composing = true;
    this.#compositionSent = false;
    this.#compositionText = "";
  }

  #compositionend(event: CompositionEvent): void {
    this.#composing = false;
    const committed = event.data !== "" ? event.data : this.#compositionText;
    this.#compositionText = "";
    if (this.#compositionSent) this.#sink.composition("end", "", null, event.timeStamp);
    this.#compositionSent = false;
    if (committed !== "") this.#sink.edit({ type: "input.text", payload: { text: committed } }, event.timeStamp);
  }

  #characterBounds(start: number, end: number): void {
    const boxes = this.#geometry?.characters(start, end) ?? [];
    this.#context.updateCharacterBounds(start, boxes);
  }
}
