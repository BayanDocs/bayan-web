// The clipboard in both directions, as raw bytes (engine protocol §14.5). A browser lets a page reach the clipboard only during the
// user's own copy, cut or paste action, so the action starts here and the engine supplies or receives the bytes; the shell decodes,
// parses and sanitizes nothing (ADR-0006 decision 3), and passes on what the browser gives, which has converted text and images itself.
//
// - Formats: the shell lists in hello the formats that the browser can exchange with a page both ways, plain text, HTML and PNG images,
//   as far as ClipboardItem.supports() says (all three in the Chromium, Firefox and WebKit that the tests pin); welcome lists those that
//   the engine reads and writes, preferred first. Paste and copy use only the formats in both lists, in the engine's order.
// - Paste: from the paste event's clipboardData, which needs no permission prompt. Text formats arrive as strings and are sent as their
//   UTF-8 bytes; images arrive as files, whose bytes are read asynchronously (src/input/queue.ts keeps later input behind them). A format
//   larger than a blob may be (§13) is left out, and so is an empty one.
// - Copy and cut: the event is cancelled, which leaves the clipboard as it was, and the engine's items for it are written with
//   navigator.clipboard.write during the event's user activation, as a ClipboardItem whose data are promises of the engine's answer
//   (Safari accepts a write only then). Where the answer lacks a format, as when nothing is selected, the promise is rejected and the
//   clipboard keeps what it held (measured in all three engines).
// - The Edit group's Paste has no paste event, so it reads with navigator.clipboard.read(), but only where that asks the browser for no
//   standing permission (clipboardReadGate below, threat T18): Chromium would ask the user to let the whole origin read the clipboard
//   for good, after which any later script of the origin could read it without a user action.

import type { ClipboardItem as ClipboardContent } from "../engine/protocol.ts";
import { MAX_BLOB_BYTES } from "../engine/protocol.ts";
import type { InputSink } from "./bridge.ts";

/** The formats that browsers exchange with a page as bytes: text formats as strings, images as PNG files. */
export const browserFormats: readonly string[] = ["text/plain", "text/html", "image/png"];

/** The parts of the browser that say which formats the shell can write: the ClipboardItem class and navigator.clipboard. */
export interface ClipboardEnvironment {
  readonly ClipboardItem?: unknown;
  readonly clipboard?: { readonly write?: unknown } | undefined;
}

/**
 * The formats the shell lists in hello (§14.5): those the browser can both give a paste event and write with navigator.clipboard.write.
 * ClipboardItem.supports() names the latter where the browser has it; where it does not, the three are the Clipboard API's mandatory
 * types. Without ClipboardItem or navigator.clipboard.write, the shell can write nothing, and lists nothing.
 */
export function shellClipboardFormats(environment: ClipboardEnvironment): string[] {
  const itemClass = environment.ClipboardItem;
  if (typeof itemClass !== "function" || typeof environment.clipboard?.write !== "function") return [];
  const supports = (itemClass as { supports?: unknown }).supports;
  return browserFormats.filter((format) => typeof supports !== "function" || supports.call(itemClass, format) === true);
}

/** The formats in both lists, which a paste reads and a copy writes, in the engine's order, the order it prefers (§14.5). */
export function sharedFormats(shell: readonly string[], engine: readonly string[]): string[] {
  const formats: string[] = [];
  for (const format of engine) if (shell.includes(format) && !formats.includes(format)) formats.push(format);
  return formats;
}

/** The parts of a paste event's clipboardData (a DataTransfer) that the shell reads. */
export interface PasteData {
  readonly types: readonly string[];
  getData(format: string): string;
  readonly items?: Iterable<{ readonly kind: string; readonly type: string; getAsFile(): Blob | null }>;
}

/** The bytes of a format, ready to transfer: an ArrayBuffer of exactly those bytes. */
function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const { buffer, byteOffset, byteLength } = bytes;
  return buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength
    ? buffer
    : (bytes.slice().buffer as ArrayBuffer);
}

/**
 * Reads the clipboard's bytes for each of `formats` that the paste event's data holds, in that order: a file of the format as its bytes,
 * text as UTF-8. Everything is taken from `data` before this returns, because a DataTransfer can be read only during its event; only a
 * file's bytes arrive later. Formats beyond `maxBytes`, and empty ones, are left out.
 */
export function readPaste(
  data: PasteData,
  formats: readonly string[],
  maxBytes: number = MAX_BLOB_BYTES,
): Promise<ClipboardContent[]> {
  const encoder = new TextEncoder();
  const pending: Promise<ClipboardContent | null>[] = [];
  for (const format of formats) {
    let file: Blob | null = null;
    for (const item of data.items ?? []) {
      if (item.kind === "file" && item.type === format) {
        file = item.getAsFile();
        break;
      }
    }
    if (file !== null) {
      const size = file.size;
      pending.push(
        size === 0 || size > maxBytes
          ? Promise.resolve(null)
          : file.arrayBuffer().then(
              (blob) => ({ mime: format, blob }),
              () => null,
            ),
      );
      continue;
    }
    if (!data.types.includes(format)) continue;
    const text = data.getData(format);
    // UTF-8 has at least as many bytes as the string has UTF-16 code units, so a longer string cannot fit, and is not encoded at all.
    if (text.length > maxBytes) continue;
    const bytes = encoder.encode(text);
    if (bytes.byteLength > 0 && bytes.byteLength <= maxBytes) {
      pending.push(Promise.resolve({ mime: format, blob: bufferOf(bytes) }));
    }
  }
  return Promise.all(pending).then((items) => items.filter((item): item is ClipboardContent => item !== null));
}

/**
 * Reads the clipboard for the interface's Paste, which has no paste event, with navigator.clipboard.read(): for each of `formats`, the
 * first of the clipboard's items that holds it, as the bytes the browser gives (Chromium, for one, sanitizes HTML that it gives this way:
 * the browser's own conversion, which the shell passes on). Formats beyond `maxBytes`, and empty ones, are left out. Rejects where the
 * browser has no read() or refuses it, as Safari does unless the user confirms, and Chromium without the permission.
 */
export async function readClipboard(
  clipboard: Partial<Pick<Clipboard, "read">> | undefined,
  formats: readonly string[],
  maxBytes: number = MAX_BLOB_BYTES,
): Promise<ClipboardContent[]> {
  if (clipboard?.read === undefined) throw new Error("The browser cannot read the clipboard.");
  const items = await (clipboard as Pick<Clipboard, "read">).read();
  const read: ClipboardContent[] = [];
  for (const format of formats) {
    const item = items.find((candidate) => candidate.types.includes(format));
    if (item === undefined) continue;
    const blob = await item.getType(format);
    if (blob.size > 0 && blob.size <= maxBytes) read.push({ mime: format, blob: await blob.arrayBuffer() });
  }
  return read;
}

/** Whether the Edit group's Paste may call navigator.clipboard.read() now (clipboardReadGate). */
export interface ClipboardReadGate {
  mayRead(): boolean;
}

/**
 * Decides whether the Edit group's Paste may read the clipboard with navigator.clipboard.read() (§14.5, threat T18): never where the call
 * would ask the browser for a standing permission. Chromium gates read() by the site permission clipboard-read, and a user's "Allow"
 * would let every later load of the origin read the clipboard without any action of the user. The permission's state is queried once,
 * which asks the user nothing, and the browser keeps the answer up to date: `granted`, which the user gave the site by their own choice,
 * allows reading; `prompt` and `denied` do not, and the Paste then points to the keyboard. A browser that has no such permission, whose
 * query refuses the name with a TypeError (Firefox and WebKit, measured for WEB-005) or that has no Permissions API, confirms each read
 * with the user itself and keeps nothing, so reading is allowed. Until the query answers, and after any other failure, it is not.
 */
export function clipboardReadGate(permissions: Pick<Permissions, "query"> | undefined): ClipboardReadGate {
  if (permissions === undefined) return { mayRead: () => true };
  let mayRead: () => boolean = () => false;
  let query: Promise<PermissionStatus>;
  try {
    // The name is not in TypeScript's list of permission names, which follows the browsers that know it.
    query = permissions.query({ name: "clipboard-read" } as unknown as PermissionDescriptor);
  } catch (error) {
    query = Promise.reject(error);
  }
  query.then(
    (status) => {
      mayRead = () => status.state === "granted";
    },
    (error: unknown) => {
      const unknownPermission = error instanceof TypeError;
      mayRead = () => unknownPermission;
    },
  );
  return { mayRead: () => mayRead() };
}

/**
 * Writes the engine's answer to clipboard.copy to the clipboard, for `formats`, the formats in both lists. Call it during the copy or cut
 * event: the ClipboardItem is made at once, with a promise for each format, which `items`, the engine's answer, fulfils with its bytes
 * unchanged, or rejects where the answer lacks the format. Resolves when the browser has written, rejects when it refused.
 */
export function writeClipboard(
  writer: Pick<Clipboard, "write">,
  itemClass: typeof ClipboardItem,
  formats: readonly string[],
  items: Promise<readonly ClipboardContent[]>,
): Promise<void> {
  if (formats.length === 0) return Promise.resolve();
  const data: Record<string, Promise<Blob>> = {};
  for (const format of formats) {
    const blob = items.then((answer) => {
      const item = answer.find((candidate) => candidate.mime === format);
      if (item === undefined) throw new Error("The engine gave no content of this format.");
      return new Blob([item.blob], { type: format });
    });
    // The browser handles the rejection through write(); this keeps a promise it never reached from counting as unhandled.
    blob.catch(() => undefined);
    data[format] = blob;
  }
  return writer.write([new itemClass(data)]);
}

/**
 * Handles the clipboard actions on a bridge's element, whatever starts them: the reserved keys Mod+C, Mod+X and Mod+V (§14.3), or the
 * browser's own menus. A paste sends the clipboard's bytes; a copy or cut writes the engine's items. `beforeAction` first tells the engine
 * a selection that the element shows and the engine does not have yet, so that it copies, cuts or pastes over what the user selected.
 * Without a format in both lists there is nothing to exchange: the event is still cancelled, and a cut deletes nothing, since its text
 * could not reach the clipboard.
 */
export function handleClipboardEvents(
  element: HTMLElement,
  sink: InputSink,
  beforeAction: (time: number) => void,
  signal: AbortSignal,
): void {
  element.addEventListener(
    "paste",
    (event) => {
      event.preventDefault();
      const formats = sink.clipboardFormats();
      const data = event.clipboardData;
      if (formats.length === 0 || data === null) return;
      beforeAction(event.timeStamp);
      sink.paste(readPaste(data, formats), event.timeStamp);
    },
    { signal },
  );
  const copy = (event: ClipboardEvent, cut: boolean) => {
    event.preventDefault();
    const formats = sink.clipboardFormats();
    const clipboard: Partial<Pick<Clipboard, "write">> | undefined = navigator.clipboard;
    if (formats.length === 0 || clipboard?.write === undefined || typeof ClipboardItem !== "function") return;
    beforeAction(event.timeStamp);
    writeClipboard(clipboard as Pick<Clipboard, "write">, ClipboardItem, formats, sink.copy(cut)).catch(
      () => undefined,
    );
  };
  element.addEventListener("copy", (event) => copy(event, false), { signal });
  element.addEventListener("cut", (event) => copy(event, true), { signal });
}
