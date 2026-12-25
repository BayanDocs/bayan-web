import { expect, type Locator, type Page, test } from "@playwright/test";
import { collectProblems } from "./collect-problems.ts";

// How deeply nested input the engine reads, in each browser's worker (the architecture review of 2026-11-20, finding L14; bayan-core#39,
// follow-up 5, and bayan-core#61, follow-up 3). The engine reads JSON into its types and its configuration up to 127 levels, serde_json's
// own recursion limit, and skips the values that its types do not have without recursion, at any depth (engine protocol §13). bayan-core's
// crates/bayan-engine/tests/engine/depth.rs checks this natively, on a thread with the engine thread's 2 MiB of stack, and in WebAssembly
// in Node.js; in a browser, WebAssembly runs on the stack that the browser gives the worker, which the module cannot set. These tests send
// depth.rs's cases, as the same JSON text, to the real engine in its worker, started as the app starts it, and check the answers that
// depth.rs expects:
//
// - a configuration (spec §3.3), the one input that the engine reads into a serde_json::Value and so recurses into as deeply as it nests:
//   127 levels are read and the engine starts; 128 are refused, and the worker host answers failed with invalid_config;
// - a request whose payload has a field that the payload's type does not have, 127 or 128 levels deep in all: the engine skips the field
//   and answers as for any other unknown field;
// - a recording with such a field, 127 or 128 levels deep, or a million: skipped the same way, and the recording refused with
//   invalid_recording for lacking what a recording holds;
// - afterwards, the engine still answers.
//
// depth.rs also sends a configuration and a request a million levels deep, which cannot reach the engine on the web: the web carries both as
// objects (spec §3.2), which the browser copies into the worker and the worker host turns into JSON text, and no browser does either for a
// value nested a million levels deep (Chromium's postMessage and WebKit's throw RangeError; Firefox copies it, and the worker host's
// JSON.stringify throws). A recording goes as bytes in a blob, so its million levels reach the engine.
//
// The limit is bayan-core's MAX_JSON_DEPTH (crates/bayan-engine/src/limits.rs, at the commit in bayan-core.pin). The two configuration
// cases find it in the engine itself, one level on either side, so if the engine's limit moves either way, one of them fails.
//
// The engine's other limits on nesting cannot be reached through the protocol at that commit: bayan-crdt's values (16 levels) and
// bayan-model's tables (32) are not part of the engine yet, which opens its mock document whatever a document's bytes hold, and the
// accessibility tree's 64 levels apply only to trees that the engine builds itself, the mock document's three levels deep. A configuration
// is the one input that the engine recurses into as deeply as it nests (limits.rs).
//
// The margin, measured on 2026-12-25 with the release build of the engine that the app serves (bayan-core.pin), on Linux x86-64: how many
// times the stack that each browser gives a dedicated worker would hold what the engine needs to read a configuration at the limit, the
// deepest that it recurses. Measured by taking stack away, never by loosening the limit: in a fresh worker, a JavaScript function recursed
// until only a given part of the stack was left, and then the engine was created from the configuration; the least that still sufficed is
// what the engine needs (scratch code, not in this repository; bayan-web#35 gives the method). With the engine's code cold, as when the
// worker host reads the configuration right after loading the module, and in brackets warm, as after a restart: Chromium 161, 12 times
// (20); Firefox 162, 51 (69); WebKit 27.2, 104 (175) on Linux's default thread stack, and 7.8 (13) on 512 KiB, the stack that macOS gives a
// thread that asks for no other size, as WebKit's workers do there, so Safari's (imitated on Linux with `ulimit -s 512`). The module's own
// stack, the first MiB of its linear memory, holds the 22,736 bytes that reading at the limit needs 46 times, in every browser. bayan-core#61
// measured depth.rs's debug test program in Node.js: about 10 times on V8's default stack and 8 times on the module's own.

/** bayan-core's MAX_JSON_DEPTH: the deepest nesting of arrays and objects that the engine reads JSON into, the top-level value counting as one. */
const maxJsonDepth = 127;

/** depth.rs's FAR_DEEPER: a million levels, two million bytes of brackets, well within the size of a blob. */
const farDeeper = 1_000_000;

/** `levels` arrays, one inside the other, around `inner`: depth.rs's nested(). */
function nested(levels: number, inner: string): string {
  return `${"[".repeat(levels)}${inner}${"]".repeat(levels)}`;
}

/** depth.rs's configuration: an object with a field that the engine does not know, `depth` levels deep in all. */
function configuration(depth: number): string {
  return `{"unknown":${nested(depth - 1, "1")}}`;
}

/** depth.rs's request: query.a11y for the open document, with a field that its payload's type does not have, `depth` levels deep in all. */
function request(id: number, docId: number, depth: number): string {
  return `{"v":1,"id":${id},"type":"query.a11y","payload":{"doc_id":${docId},"unknown":${nested(depth - 2, "1")}}}`;
}

/** depth.rs's recording: nothing but a field that a recording does not have, `depth` levels deep in all. */
function recording(depth: number): string {
  return `{"unknown":${nested(depth - 1, "1")}}`;
}

/** The first of the test's own request identifiers, far above any that the app gives (its client counts from 1). */
const firstId = Number.MAX_SAFE_INTEGER - 99;

/**
 * Before the app starts, adds the configuration `text` to the worker host's init message, as the object that `text` parses to, which the
 * worker host turns back into exactly this text for the engine. Otherwise the app starts the worker as always: its files checked against
 * their hashes, through the bayan-script-url policy, with the module's hash in init. The wrapper also keeps the worker, and records the
 * worker host's control messages, the engine's engine.error events and the open document's identifier.
 */
async function startWithConfiguration(page: Page, text: string): Promise<void> {
  await page.addInitScript((configText) => {
    const config: unknown = JSON.parse(configText);
    if (JSON.stringify(config) !== configText)
      throw new Error("The configuration does not survive the worker host's JSON.stringify.");
    const scope = { control: [] as unknown[], errors: [] as unknown[], docId: null as unknown };
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, transfer?: Transferable[]) {
      const envelope = message as { worker?: unknown } | null;
      if (envelope?.worker === "init") {
        Object.assign(globalThis, { __engineWorker: this });
        this.addEventListener("message", (event: MessageEvent<unknown>) => {
          const data = event.data as { worker?: unknown; type?: unknown; payload?: { doc_id?: unknown } } | null;
          if (typeof data?.worker === "string") scope.control.push(data);
          if (data?.type === "engine.error") scope.errors.push(data);
          if (data?.type === "doc.opened") scope.docId = data.payload?.doc_id;
        });
        return Reflect.apply(post, this, [{ ...envelope, config }, transfer]);
      }
      return Reflect.apply(post, this, [message, transfer]);
    } as typeof Worker.prototype.postMessage;
    Object.assign(globalThis, { __depth: scope });
  }, text);
}

/** Waits until the engine has started or failed to start, and returns the element whose data-engine-state says which. */
async function settle(page: Page): Promise<Locator> {
  const state = page.locator(".document-view");
  await expect(state).toHaveAttribute("data-engine-state", /^(?:ready|failed)$/, { timeout: 30_000 });
  return state;
}

/** The worker host's control messages so far (spec §3.2): ready or failed. */
async function controlMessages(page: Page): Promise<unknown[]> {
  return page.evaluate(() => (globalThis as unknown as { __depth: { control: unknown[] } }).__depth.control.slice());
}

/** The engine.error events so far (spec §12), such as the one that follows a panic. */
async function engineErrors(page: Page): Promise<unknown[]> {
  return page.evaluate(() => (globalThis as unknown as { __depth: { errors: unknown[] } }).__depth.errors.slice());
}

/** What matters of the engine's reply: whether it succeeded, its error's code, and the role of the accessibility tree's root that it holds. */
interface Answer {
  readonly ok: unknown;
  readonly code: unknown;
  readonly role: unknown;
}

/**
 * Sends the engine request `id` and returns its reply. The request goes as the object that `text` parses to, which the worker host turns
 * back into exactly this text; with `asRecording`, it is diag.replay with `text` as the recording's bytes in a blob instead.
 */
async function ask(page: Page, id: number, text: string, asRecording = false): Promise<Answer> {
  return page.evaluate(
    ({ id, text, asRecording }) => {
      const worker = (globalThis as unknown as { __engineWorker: Worker }).__engineWorker;
      const answer = new Promise<Answer>((resolve) => {
        worker.addEventListener("message", function listen(event: MessageEvent<unknown>) {
          const reply = event.data as {
            re?: unknown;
            ok?: unknown;
            error?: { code?: unknown };
            payload?: { root?: { role?: unknown } };
          } | null;
          if (reply?.re !== id) return;
          worker.removeEventListener("message", listen);
          resolve({ ok: reply.ok, code: reply.error?.code, role: reply.payload?.root?.role });
        });
      });
      if (asRecording) {
        const bytes = new TextEncoder().encode(text);
        worker.postMessage({ v: 1, id, type: "diag.replay", payload: { blob: bytes.buffer } }, [bytes.buffer]);
      } else {
        const message: unknown = JSON.parse(text);
        if (JSON.stringify(message) !== text)
          throw new Error("The request does not survive the worker host's JSON.stringify.");
        worker.postMessage(message);
      }
      return answer;
    },
    { id, text, asRecording },
  );
}

const readTheDocument: Answer = { ok: true, code: undefined, role: "document" };
const refusedTheRecording: Answer = { ok: false, code: "invalid_recording", role: undefined };

test(`a configuration ${maxJsonDepth} levels deep starts the engine, which skips fields of any depth in requests and recordings`, async ({
  page,
}) => {
  const problems = await collectProblems(page);
  await startWithConfiguration(page, configuration(maxJsonDepth));
  await page.goto("/");
  const state = await settle(page);
  // The engine read the configuration, and the app's session runs on it: the document opens.
  expect(await controlMessages(page)).toEqual([{ worker: "ready", engine_version: expect.any(String) }]);
  await expect(state).toHaveAttribute("data-engine-state", "ready");
  const docIdOf = () => page.evaluate(() => (globalThis as unknown as { __depth: { docId: unknown } }).__depth.docId);
  await expect.poll(docIdOf, { timeout: 30_000 }).toEqual(expect.any(Number));
  const docId = (await docIdOf()) as number;

  let id = firstId;
  for (const depth of [maxJsonDepth, maxJsonDepth + 1]) {
    await test.step(`a request ${depth} levels deep is answered`, async () => {
      expect(await ask(page, id, request(id, docId, depth))).toEqual(readTheDocument);
      id += 1;
    });
  }
  for (const depth of [maxJsonDepth, maxJsonDepth + 1, farDeeper]) {
    await test.step(`a recording ${depth} levels deep is refused for what it lacks`, async () => {
      expect(await ask(page, id, recording(depth), true)).toEqual(refusedTheRecording);
      id += 1;
    });
  }
  await test.step("the engine still answers", async () => {
    expect(await ask(page, id, `{"v":1,"id":${id},"type":"query.a11y","payload":{"doc_id":${docId}}}`)).toEqual(
      readTheDocument,
    );
  });

  // Nothing failed: the engine never panicked, the worker host never failed, and the app goes on using the engine.
  expect(await engineErrors(page)).toEqual([]);
  expect(await controlMessages(page)).toHaveLength(1);
  await expect(state).toHaveAttribute("data-engine-state", "ready");
  await expect(page.getByTestId("a11y-mirror").getByRole("heading", { level: 1 })).toBeAttached();
  expect(await problems()).toEqual([]);
});

test(`a configuration ${maxJsonDepth + 1} levels deep is refused: the worker host reports invalid_config, and the engine never starts`, async ({
  page,
}) => {
  await startWithConfiguration(page, configuration(maxJsonDepth + 1));
  await page.goto("/");
  const state = await settle(page);
  expect(await controlMessages(page)).toEqual([{ worker: "failed", reason: "invalid_config" }]);
  await expect(state).toHaveAttribute("data-engine-state", "failed");
  // The app stopped, terminated its worker and says so in its live region.
  await expect(page.locator(".document-status")).toHaveText(
    "The engine could not be started. Reload the page to try again.",
  );
  await expect.poll(() => page.workers().length).toBe(0);
  await expect(page.getByTestId("a11y-mirror").getByRole("heading")).toHaveCount(0);
});
