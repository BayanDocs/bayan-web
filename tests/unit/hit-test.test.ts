import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EngineClient } from "../../src/engine/client.ts";
import { type A11yNode, BLU_PER_DIP, type PageInfo, PROTOCOL_VERSION } from "../../src/engine/protocol.ts";
import { hitTest } from "../../src/view/hit-test.ts";
import { contentLayout, pageAreaSize, type ViewTransform } from "../../src/view/tiles.ts";

// query.hit's whole path in the shell (src/view/hit-test.ts, engine protocol §14.4), against the pinned engine: the WebAssembly module
// and glue of the engine package that the app serves (engine-package/, built from bayan-core.pin, never a copy), run in Node.js, behind a
// small stand-in for the worker host, with the real EngineClient and its checks. Only the browser's Worker transport is not real. Nothing
// in the app asks for a text position yet; the browser tests come with the first caller (WEB-101, WEB-102), and on the orchestrator's
// decision for WEB-005 this test takes their place until then.

const packageUrl = new URL("../../engine-package/", import.meta.url);

/** The parts of bayan-wasm's WasmEngine that the stand-in uses. */
interface WasmEngine {
  post(message: string, receivedMs: number): string;
  blobPut(bytes: Uint8Array): number;
}

/**
 * A stand-in for the worker host (spec §3.2): hands each message to the engine as JSON, puts a blob into the engine's store first, and
 * delivers the engine's answers as message events, the reply before the events it caused, as the worker host does.
 */
class EngineHost extends EventTarget {
  readonly #engine: WasmEngine;

  constructor(engine: WasmEngine) {
    super();
    this.#engine = engine;
  }

  postMessage(message: { payload?: Record<string, unknown> }): void {
    const payload = message.payload;
    if (payload !== undefined && payload["blob"] instanceof ArrayBuffer) {
      payload["blob"] = this.#engine.blobPut(new Uint8Array(payload["blob"]));
    }
    const answers = JSON.parse(this.#engine.post(JSON.stringify(message), 0)) as unknown[];
    setTimeout(() => {
      for (const data of answers) this.dispatchEvent(new MessageEvent("message", { data }));
    });
  }

  terminate(): void {}
}

/** Opens the mock document in the pinned engine at zoom 1, and returns what the shell knows then: its pages and its tree. */
async function openMockDocument() {
  const glue = (await import(new URL("bayan_wasm.js", packageUrl).href)) as {
    initSync(options: { module: Uint8Array }): void;
    WasmEngine: new (config: string) => WasmEngine;
  };
  glue.initSync({ module: readFileSync(new URL("bayan_wasm_bg.wasm", packageUrl)) });
  const client = new EngineClient(new EngineHost(new glue.WasmEngine("")) as unknown as Worker, {
    isBitmap: () => false,
  });
  let pages: readonly PageInfo[] = [];
  client.on("view.pages", (payload) => {
    pages = payload.pages;
  });
  await client.request("hello", {
    protocol_versions: [PROTOCOL_VERSION],
    shell: { name: "bayan-web", version: "0.0.0", platform: "linux", runtime: "browser" },
    capabilities: { ime: true, accessibility: true, clipboard_formats: ["text/plain"] },
  });
  const opened = await client.request("doc.open", { blob: new ArrayBuffer(0) });
  const viewport = { width: 1200, height: 900 };
  await client.request("view.set", {
    doc_id: opened.doc_id,
    viewport: { x: 0, y: 0, ...viewport },
    zoom: 1,
    device_scale: 1,
    mode: "print",
  });
  const tree = await client.request("query.a11y", { doc_id: opened.doc_id });
  const transform: ViewTransform = {
    zoom: 1,
    devicePixelRatio: 1,
    layout: contentLayout(pageAreaSize(pages), 1, viewport.width),
    scrollX: 0,
    scrollY: 0,
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
  };
  return { client, docId: opened.doc_id, pages, root: tree.root, transform };
}

/** The node with the identifier, found one node at a time. */
function nodeWith(root: A11yNode, id: number): A11yNode {
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop() as A11yNode;
    if (node.id === id) return node;
    for (const child of node.children ?? []) pending.push(child);
  }
  throw new Error(`no node ${id}`);
}

describe("query.hit (spec §14.4) through the client, against the pinned engine", () => {
  it("gives the character under a point and the caret at its nearer edge: the left half before it in English, after it in Arabic", async () => {
    const { client, docId, pages, root, transform } = await openMockDocument();
    /** A point at `fraction` of the width of the character at `offset` of node `id`, in CSS pixels from the scroller's corner. */
    const pointIn = (id: number, offset: number, fraction: number) => {
      const node = nodeWith(root, id);
      const page = pages[node.bounds?.page ?? -1] as PageInfo;
      const box = (node.chars ?? []).find((candidate) => candidate.start === offset);
      if (box === undefined) throw new Error(`no box for ${id}:${offset}`);
      // The inverse of pointerToView: BLU on the page to CSS pixels at zoom 1, then from the view origin to the scroller's corner.
      const x = (page.x + box.rect.x + box.rect.width * fraction) / BLU_PER_DIP + transform.layout.originX;
      const y = (page.y + box.rect.y + box.rect.height / 2) / BLU_PER_DIP + transform.layout.originY;
      return [x, y] as const;
    };
    // The first heading, node 2, left to right: the "a" of "BayanDocs".
    expect(await hitTest(client, docId, transform, ...pointIn(2, 1, 0.25))).toEqual({
      node: 2,
      caret: 1,
      character: 1,
    });
    expect(await hitTest(client, docId, transform, ...pointIn(2, 1, 0.75))).toEqual({
      node: 2,
      caret: 2,
      character: 1,
    });
    // The Arabic paragraph, node 35, right to left: its second letter. Its right half gives the offset before it.
    expect(await hitTest(client, docId, transform, ...pointIn(35, 1, 0.75))).toEqual({
      node: 35,
      caret: 1,
      character: 1,
    });
    expect(await hitTest(client, docId, transform, ...pointIn(35, 1, 0.25))).toEqual({
      node: 35,
      caret: 2,
      character: 1,
    });
    // Off the pages, above the first one: nothing.
    expect(await hitTest(client, docId, transform, transform.layout.originX + 10, transform.layout.originY - 10)).toBe(
      null,
    );
  });

  it("converts the point as input.pointer's are: the view origin and the scroll position count", async () => {
    const sent: Record<string, unknown>[] = [];
    const client = {
      request: (type: string, payload: Record<string, unknown>) => {
        sent.push({ type, ...payload });
        return Promise.resolve({ hit: null });
      },
    } as unknown as Pick<EngineClient, "request">;
    const transform: ViewTransform = {
      zoom: 2,
      devicePixelRatio: 2,
      layout: { originX: 192, originY: 24, width: 2000, height: 4000 },
      scrollX: 30,
      scrollY: 500,
      viewportWidth: 800,
      viewportHeight: 600,
    };
    expect(await hitTest(client, 7, transform, 202, 29)).toBe(null);
    expect(sent).toEqual([{ type: "query.hit", doc_id: 7, x: 40, y: 505 }]);
  });
});
