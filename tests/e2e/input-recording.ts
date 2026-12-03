import { expect, type Page } from "@playwright/test";
import { pageBox, waitForDocument } from "./document.ts";

// What the input tests read and do (input.spec.ts, text-input.spec.ts, clipboard.spec.ts): the input messages the app sends to the engine's
// worker, recorded by wrapping Worker.prototype.postMessage before the app starts, and the editable text and selection as the input
// bridge's element shows them, which are the engine's answer.

/** An input message as the app sent it, with the fields the tests read; a field the message lacks is left out. */
export interface SentInput {
  type: string;
  phase?: string;
  text?: string;
  key?: string;
  ctrl?: boolean;
  meta?: boolean;
  /** input.text's range (engine protocol §14.4). */
  replace?: { node: number; start: number; end: number };
  /** input.select's ends (§14.4). */
  anchor?: { node: number; offset: number };
  focus?: { node: number; offset: number };
  /** input.paste's items, with their bytes as numbers (§14.5). */
  items?: { mime: string; bytes: number[] }[];
  /** clipboard.copy's cut (§14.5). */
  cut?: boolean;
}

/** The mock document's editable line, node 5 (bayan-engine's mock document; text-input.json names it too). */
export const editableNode = 5;

/** Records the input messages, and clipboard.copy, that the app sends to the engine's worker. */
export async function recordInput(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const sent: SentInput[] = [];
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, transfer?: Transferable[]) {
      const envelope = message as { type?: unknown; payload?: Record<string, unknown> };
      const type = envelope.type;
      if (
        typeof type === "string" &&
        ((type.startsWith("input.") && type !== "input.pointer") || type === "clipboard.copy")
      ) {
        const payload = envelope.payload ?? {};
        const modifiers = payload["modifiers"] as { ctrl?: boolean; meta?: boolean } | undefined;
        const items = payload["items"] as { mime: string; blob: ArrayBuffer }[] | undefined;
        sent.push({
          type,
          ...(typeof payload["phase"] === "string" ? { phase: payload["phase"] } : {}),
          ...(typeof payload["text"] === "string" ? { text: payload["text"] } : {}),
          ...(typeof payload["key"] === "string" ? { key: payload["key"] } : {}),
          ...(modifiers?.ctrl ? { ctrl: true } : {}),
          ...(modifiers?.meta ? { meta: true } : {}),
          ...(payload["replace"] ? { replace: payload["replace"] as NonNullable<SentInput["replace"]> } : {}),
          ...(payload["anchor"] ? { anchor: payload["anchor"] as NonNullable<SentInput["anchor"]> } : {}),
          ...(payload["focus"] ? { focus: payload["focus"] as NonNullable<SentInput["focus"]> } : {}),
          // The bytes are read before they are transferred, which detaches them.
          ...(Array.isArray(items)
            ? { items: items.map((item) => ({ mime: item.mime, bytes: Array.from(new Uint8Array(item.blob)) })) }
            : {}),
          ...(typeof payload["cut"] === "boolean" ? { cut: payload["cut"] } : {}),
        });
      }
      return Reflect.apply(post, this, [message, transfer]);
    } as typeof Worker.prototype.postMessage;
    Object.assign(globalThis, { __sentInput: sent });
  });
}

/** The messages recorded so far. */
export async function sentInput(page: Page): Promise<SentInput[]> {
  return page.evaluate(() => (globalThis as unknown as { __sentInput: SentInput[] }).__sentInput.slice());
}

/** The input bridge's element. */
export const bridge = (page: Page) => page.locator(".input-bridge");

/** The engine's editable text as the input bridge shows it (the text area's value, or the EditContext element's text). */
export async function engineText(page: Page): Promise<string> {
  return bridge(page).evaluate((element) =>
    element instanceof HTMLTextAreaElement ? element.value : (element.textContent ?? ""),
  );
}

/** The caret as the bridge holds it, for screen readers: the text area's selection, or the DOM selection in the EditContext element. */
export async function bridgeCaret(page: Page): Promise<number | null> {
  return (await bridgeSelection(page))?.focus ?? null;
}

/**
 * The selection as the bridge holds it, with its direction: the text area's selection, or the DOM selection in the EditContext element;
 * null where there is none in the element.
 */
export async function bridgeSelection(page: Page): Promise<{ anchor: number; focus: number } | null> {
  return bridge(page).evaluate((element) => {
    if (element instanceof HTMLTextAreaElement) {
      const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = element;
      return direction === "backward" ? { anchor: end, focus: start } : { anchor: start, focus: end };
    }
    const selection = document.getSelection();
    if (selection === null || !element.contains(selection.anchorNode) || !element.contains(selection.focusNode))
      return null;
    return { anchor: selection.anchorOffset, focus: selection.focusOffset };
  });
}

/** Opens the app, waits for the document, and gives the document keyboard focus by clicking its first page. */
export async function openAndFocus(page: Page): Promise<void> {
  await page.goto("/");
  await waitForDocument(page);
  const first = await pageBox(page, 0);
  await page.getByTestId("document-scroller").click({ position: { x: first.x + first.width / 2, y: first.y + 60 } });
  await expect(bridge(page)).toBeFocused();
}

/** Makes the app choose the bridge that Firefox and Safari use, in Chromium too, by taking EditContext away before it starts. */
export async function withoutEditContext(page: Page): Promise<void> {
  await page.addInitScript(() => Reflect.deleteProperty(globalThis, "EditContext"));
}
