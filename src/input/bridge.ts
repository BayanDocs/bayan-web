// The input bridge (ADR-0014 §5): the one focusable, editable element through which keyboards, input methods and the clipboard reach the
// engine. Two implementations share this interface: EditContext where the browser has it (Chromium), and a hidden text area positioned at
// the caret elsewhere (Firefox, Safari). Both translate what the browser reports into the engine's input messages (spec §6.5, §14.4,
// §14.5) and keep the engine's editable text and selection in the element, so that input methods see the text around the caret and
// screen readers follow the caret and read the selection (the accessibility mirror's editable text, src/a11y/mirror.ts).

import type { ClipboardItem as ClipboardContent, CompositionPhase, InputKey, TextRange } from "../engine/protocol.ts";
import type { EditMessage } from "./edits.ts";
import type { KeyData } from "./keys.ts";

/**
 * Where a bridge sends what it receives. Times are performance.now() times of the key press or input event that caused the message.
 * Offsets are UTF-16 code units of the editable text as the bridge mirrors it.
 */
export interface InputSink {
  key(message: Omit<InputKey, "doc_id">, time: number): void;
  /** input.text or input.select for an edit of the editable text, as src/input/edits.ts makes them (§14.4). */
  edit(message: EditMessage, time: number): void;
  composition(phase: CompositionPhase, text: string, selection: TextRange | null, time: number): void;
  /** input.paste with the clipboard's bytes once they are read, for the formats that both sides list (§14.5). */
  paste(items: Promise<readonly ClipboardContent[]>, time: number): void;
  /** clipboard.copy: resolves with the engine's items for the copy or cut, or rejects when the engine gave none (§14.5). */
  copy(cut: boolean): Promise<readonly ClipboardContent[]>;
  /** The clipboard formats in both lists, the shell's and the engine's: what a paste reads and a copy writes (§14.5). */
  clipboardFormats(): readonly string[];
  /** The bridge's element gained or lost keyboard focus. */
  focusChanged(focused: boolean): void;
}

/**
 * The engine's editable text around the caret: the editable accessibility node, its text, and the accessibility caret and selection
 * (spec §6.6, §14.7 item 2).
 */
export interface EditableState {
  /** The editable accessibility node, whose text the bridge mirrors, or null when there is none. */
  readonly node: number | null;
  /** The accessible name of the editable text. */
  readonly name: string;
  readonly text: string;
  /** The caret, in UTF-16 code units into `text`, or null when the caret is elsewhere; where text is selected, the selection's focus. */
  readonly caret: number | null;
  /** The selection's anchor, the end that stays when it is extended: equal to `caret` when nothing is selected, and null with it. */
  readonly anchor: number | null;
}

/** The state without editable text: no document, or a caret elsewhere. */
export const noEditableState: EditableState = { node: null, name: "", text: "", caret: null, anchor: null };

/** Where things are on screen, in CSS pixels relative to the viewport (client coordinates). */
export interface ScreenGeometry {
  /** The document's visible area. (DOMRect, not DOMRectReadOnly: Chromium's EditContext accepts only the former.) */
  readonly control: DOMRect;
  /** The caret, or null when it is not on screen. */
  readonly caret: DOMRect | null;
  /** The boxes of the editable text's characters from `start` to `end` (UTF-16 code units). */
  readonly characters: (start: number, end: number) => DOMRect[];
}

export interface BridgeOptions {
  /** The engine's key data from the UI manifest (spec §14.3), which decides which presses the bridge sends to the engine (src/input/keys.ts). */
  readonly keys: () => KeyData;
}

export interface InputBridge {
  readonly kind: "edit-context" | "hidden-element";
  /** The focusable element; it belongs in the accessibility mirror where the editable text is. */
  readonly element: HTMLElement;
  /** Gives the element keyboard focus without scrolling. */
  focus(): void;
  /** The engine's editable text, caret or selection changed. While a composition is under way the bridge keeps its own text until it ends. */
  sync(state: EditableState): void;
  /** The engine refused an edit the bridge sent: the element shows the engine's last state again, instead of what the edit expected. */
  restore(): void;
  /** The caret or the view moved. */
  place(geometry: ScreenGeometry): void;
  destroy(): void;
}

/** The time a message should be measured from: the key press that caused it, if it came within the same moment, else the event itself. */
export function originTime(eventTime: number, lastKeyDown: number): number {
  return eventTime - lastKeyDown >= 0 && eventTime - lastKeyDown < 100 ? lastKeyDown : eventTime;
}

/** Positions the hidden element over a rectangle in client coordinates. */
export function placeAt(element: HTMLElement, rect: DOMRectReadOnly | null): void {
  if (rect === null) return;
  element.style.left = `${Math.round(rect.left)}px`;
  element.style.top = `${Math.round(rect.top)}px`;
  element.style.height = `${Math.max(1, Math.round(rect.height))}px`;
  element.style.fontSize = `${Math.max(1, Math.round(rect.height * 0.8))}px`;
}
