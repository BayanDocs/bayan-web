import { describe, expect, it, vi } from "vitest";
import {
  clipboardReadGate,
  type PasteData,
  readClipboard,
  readPaste,
  sharedFormats,
  shellClipboardFormats,
  writeClipboard,
} from "../../src/input/clipboard.ts";

// The clipboard as raw bytes (src/input/clipboard.ts, engine protocol §14.5): which formats the shell lists, what a paste reads from the
// paste event's data, and what a copy writes. The browsers' own clipboards are tested end to end in tests/e2e/clipboard.spec.ts.

/** A stand-in for ClipboardItem: records the data it was made with; `supports` as the browser's ClipboardItem.supports() answers. */
function itemClass(supported: readonly string[] | null) {
  class Item {
    static made: Record<string, Promise<Blob>>[] = [];
    readonly data: Record<string, Promise<Blob>>;
    constructor(data: Record<string, Promise<Blob>>) {
      this.data = data;
      Item.made.push(data);
    }
    static supports?: (type: string) => boolean;
  }
  if (supported !== null) Item.supports = (type: string) => supported.includes(type);
  return Item;
}

const writer = { write: () => Promise.resolve() };

const bytesOf = async (blob: ArrayBuffer | Blob) =>
  Array.from(new Uint8Array(blob instanceof Blob ? await blob.arrayBuffer() : blob));

/** A paste event's data: text formats as strings, files as blobs. */
function pasteData(text: Record<string, string>, files: Record<string, Blob> = {}): PasteData {
  return {
    types: [...Object.keys(text), ...(Object.keys(files).length > 0 ? ["Files"] : [])],
    getData: (format: string) => text[format] ?? "",
    items: [
      ...Object.keys(text).map((type) => ({ kind: "string", type, getAsFile: () => null })),
      ...Object.entries(files).map(([type, blob]) => ({ kind: "file", type, getAsFile: () => blob })),
    ],
  };
}

describe("the clipboard formats", () => {
  it("are plain text, HTML and PNG images, as far as ClipboardItem.supports() says", () => {
    const clipboard = writer;
    expect(shellClipboardFormats({ ClipboardItem: itemClass(null), clipboard })).toEqual([
      "text/plain",
      "text/html",
      "image/png",
    ]);
    expect(shellClipboardFormats({ ClipboardItem: itemClass(["text/plain", "image/svg+xml"]), clipboard })).toEqual([
      "text/plain",
    ]);
  });

  it("are none where the browser cannot write to the clipboard", () => {
    expect(shellClipboardFormats({ ClipboardItem: undefined, clipboard: writer })).toEqual([]);
    expect(shellClipboardFormats({ ClipboardItem: itemClass(null), clipboard: undefined })).toEqual([]);
    expect(shellClipboardFormats({ ClipboardItem: itemClass(null), clipboard: {} })).toEqual([]);
  });

  it("that a paste reads and a copy writes are those in both lists, in the engine's order", () => {
    expect(sharedFormats(["text/plain", "text/html", "image/png"], ["image/png", "text/rtf", "text/plain"])).toEqual([
      "image/png",
      "text/plain",
    ]);
    expect(sharedFormats(["text/plain"], ["text/plain", "text/plain"])).toEqual(["text/plain"]);
    expect(sharedFormats(["text/plain"], [])).toEqual([]);
  });
});

describe("a paste", () => {
  it("reads text formats as their UTF-8 bytes, characters outside the Basic Multilingual Plane included", async () => {
    const items = await readPaste(pasteData({ "text/plain": "a😀é", "text/html": "<b>x</b>" }), [
      "text/plain",
      "text/html",
    ]);
    expect(items.map((item) => item.mime)).toEqual(["text/plain", "text/html"]);
    expect(await bytesOf(items[0]?.blob as ArrayBuffer)).toEqual([97, 240, 159, 152, 128, 195, 169]);
    expect(await bytesOf(items[1]?.blob as ArrayBuffer)).toEqual([60, 98, 62, 120, 60, 47, 98, 62]);
    // Each item has an ArrayBuffer of its own, to transfer.
    expect(items[0]?.blob).toBeInstanceOf(ArrayBuffer);
  });

  it("reads an image from the file the browser gives, with its bytes unchanged", async () => {
    const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
    const items = await readPaste(pasteData({ "text/plain": "x" }, { "image/png": png }), ["image/png", "text/plain"]);
    expect(items.map((item) => item.mime)).toEqual(["image/png", "text/plain"]);
    expect(await bytesOf(items[0]?.blob as ArrayBuffer)).toEqual([137, 80, 78, 71]);
  });

  it("reads only the formats asked for, and leaves out those the clipboard lacks, empty ones and those beyond a blob's size", async () => {
    const data = pasteData({ "text/plain": "", "text/html": "<i>too long</i>", "text/rtf": "{\\rtf1}" });
    expect(await readPaste(data, ["text/plain", "image/png"])).toEqual([]);
    expect(await readPaste(data, ["text/html"], 8)).toEqual([]);
    expect((await readPaste(data, ["text/html"], 15)).map((item) => item.mime)).toEqual(["text/html"]);
    const big = new Blob([new Uint8Array(9)], { type: "image/png" });
    expect(await readPaste(pasteData({}, { "image/png": big }), ["image/png"], 8)).toEqual([]);
  });

  it("does not encode a string that has more UTF-16 code units than a blob may have bytes, since its UTF-8 could not fit", async () => {
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      expect(await readPaste(pasteData({ "text/plain": "123456789" }), ["text/plain"], 8)).toEqual([]);
      expect(encode).not.toHaveBeenCalled();
      // Eight code units can still fit, and are encoded: here as eight bytes.
      expect(
        (await readPaste(pasteData({ "text/plain": "12345678" }), ["text/plain"], 8)).map((item) => item.mime),
      ).toEqual(["text/plain"]);
      expect(encode).toHaveBeenCalledTimes(1);
    } finally {
      encode.mockRestore();
    }
  });

  it("takes everything from the event's data before it returns, since the data can be read only during the event", async () => {
    let readable = true;
    const data: PasteData = {
      types: ["text/plain"],
      getData: () => {
        if (!readable) throw new Error("the event is over");
        return "now";
      },
      items: [],
    };
    const items = readPaste(data, ["text/plain"]);
    readable = false;
    expect((await items).length).toBe(1);
  });
});

describe("a copy", () => {
  it("makes the ClipboardItem at once, with a promise for each format, fulfilled with the engine's bytes unchanged", async () => {
    const Item = itemClass(null);
    let answer: (items: { mime: string; blob: ArrayBuffer }[]) => void = () => undefined;
    const items = new Promise<{ mime: string; blob: ArrayBuffer }[]>((resolve) => {
      answer = resolve;
    });
    const written: unknown[][] = [];
    const record = {
      write: (data: unknown[]) => {
        written.push(data);
        return Promise.resolve();
      },
    };
    const done = writeClipboard(
      record as unknown as Pick<Clipboard, "write">,
      Item as unknown as typeof ClipboardItem,
      ["text/plain"],
      items,
    );
    // Before the engine answered: the item exists and has been handed to the browser.
    expect(written.length).toBe(1);
    expect(Object.keys(Item.made[0] ?? {})).toEqual(["text/plain"]);
    answer([{ mime: "text/plain", blob: new Uint8Array([97, 255, 98]).buffer }]);
    const blob = await Item.made[0]?.["text/plain"];
    expect(blob?.type).toBe("text/plain");
    expect(await bytesOf(blob as Blob)).toEqual([97, 255, 98]);
    await done;
  });

  it("rejects the promise of a format the engine did not give, as when nothing is selected, so the clipboard keeps its content", async () => {
    const Item = itemClass(null);
    await writeClipboard(writer, Item as unknown as typeof ClipboardItem, ["text/plain"], Promise.resolve([]));
    await expect(Item.made[0]?.["text/plain"]).rejects.toThrow(/no content/);
  });

  it("writes nothing without a format in both lists", async () => {
    const Item = itemClass(null);
    let calls = 0;
    const count = {
      write: () => {
        calls += 1;
        return Promise.resolve();
      },
    };
    await writeClipboard(count, Item as unknown as typeof ClipboardItem, [], Promise.resolve([]));
    expect(calls).toBe(0);
    expect(Item.made).toEqual([]);
  });
});

describe("the Edit group's Paste", () => {
  /** A stand-in for navigator.clipboard.read(): ClipboardItems with their types and blobs. */
  const clipboardWith = (...items: Record<string, Blob>[]) => ({
    read: () =>
      Promise.resolve(
        items.map((item) => ({
          types: Object.keys(item),
          getType: (type: string) => Promise.resolve(item[type] as Blob),
        })) as unknown as ClipboardItems,
      ),
  });

  it("reads, for each format in both lists, the first item that holds it, with the bytes the browser gives", async () => {
    const text = new Blob(["café"], { type: "text/plain" });
    const later = new Blob(["second item"], { type: "text/plain" });
    const png = new Blob([new Uint8Array([137, 80])], { type: "image/png" });
    const items = await readClipboard(
      clipboardWith(
        { "text/html": new Blob(["<i>x</i>"]), "image/png": png },
        { "text/plain": text },
        { "text/plain": later },
      ),
      ["text/plain", "image/png"],
    );
    expect(items.map((item) => item.mime)).toEqual(["text/plain", "image/png"]);
    expect(await bytesOf(items[0]?.blob as ArrayBuffer)).toEqual([99, 97, 102, 195, 169]);
    expect(await bytesOf(items[1]?.blob as ArrayBuffer)).toEqual([137, 80]);
  });

  it("leaves out empty formats and those beyond a blob's size, and rejects where the browser cannot or will not read", async () => {
    const clipboard = clipboardWith({ "text/plain": new Blob([""]), "image/png": new Blob([new Uint8Array(9)]) });
    expect(await readClipboard(clipboard, ["text/plain", "image/png"], 8)).toEqual([]);
    await expect(readClipboard(undefined, ["text/plain"])).rejects.toThrow(/cannot read/);
    await expect(readClipboard({}, ["text/plain"])).rejects.toThrow(/cannot read/);
    const refusing = { read: () => Promise.reject(new DOMException("Not allowed", "NotAllowedError")) };
    await expect(readClipboard(refusing, ["text/plain"])).rejects.toThrow(/Not allowed/);
  });
});

describe("the Edit group's Paste and the clipboard-read permission (threat T18)", () => {
  /** A stand-in for navigator.permissions whose query answers with a PermissionStatus in `state`, or fails with `error`. */
  const permissions = (answer: { state: PermissionState } | { error: unknown } | { throws: unknown }) => {
    const asked: unknown[] = [];
    const status = "state" in answer ? { state: answer.state } : null;
    return {
      asked,
      status,
      query: (descriptor: PermissionDescriptor) => {
        asked.push(descriptor);
        if ("throws" in answer) throw answer.throws;
        return status !== null
          ? Promise.resolve(status as PermissionStatus)
          : Promise.reject((answer as { error: unknown }).error);
      },
    };
  };
  /** Lets the query's answer arrive. */
  const settled = () => new Promise((resolve) => setTimeout(resolve));

  it("reads where the user has granted the site clipboard-read, and asks only the permission's state", async () => {
    const granted = permissions({ state: "granted" });
    const gate = clipboardReadGate(granted);
    expect(gate.mayRead()).toBe(false);
    await settled();
    expect(gate.mayRead()).toBe(true);
    expect(granted.asked).toEqual([{ name: "clipboard-read" }]);
  });

  it("does not read where reading would ask for a standing permission, or where it is denied", async () => {
    const prompt = clipboardReadGate(permissions({ state: "prompt" }));
    const denied = clipboardReadGate(permissions({ state: "denied" }));
    await settled();
    expect(prompt.mayRead()).toBe(false);
    expect(denied.mayRead()).toBe(false);
  });

  it("follows the permission's state as the browser updates it", async () => {
    const changing = permissions({ state: "prompt" });
    const gate = clipboardReadGate(changing);
    await settled();
    expect(gate.mayRead()).toBe(false);
    (changing.status as { state: PermissionState }).state = "granted";
    expect(gate.mayRead()).toBe(true);
    (changing.status as { state: PermissionState }).state = "denied";
    expect(gate.mayRead()).toBe(false);
  });

  it("reads where the browser has no clipboard-read permission, and so confirms each read itself (Firefox, WebKit)", async () => {
    const unknownName = new TypeError("'clipboard-read' is not a valid value for enumeration PermissionName.");
    const refused = clipboardReadGate(permissions({ error: unknownName }));
    const thrown = clipboardReadGate(permissions({ throws: unknownName }));
    await settled();
    expect(refused.mayRead()).toBe(true);
    expect(thrown.mayRead()).toBe(true);
    // Without a Permissions API at all, there is no permission to ask for either.
    expect(clipboardReadGate(undefined).mayRead()).toBe(true);
  });

  it("does not read after any other failure of the query", async () => {
    const gate = clipboardReadGate(permissions({ error: new DOMException("Not fully active", "InvalidStateError") }));
    await settled();
    expect(gate.mayRead()).toBe(false);
  });
});
