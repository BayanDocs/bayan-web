import { type Browser, expect, type Page, test } from "@playwright/test";
import type { A11yNode, EngineEvent } from "../../src/engine/protocol.ts";
import { collectProblems } from "./collect-problems.ts";
import { keepWorker, waitForDocument } from "./document.ts";
import { rewriteHello, sentTypes } from "./engine-failures.ts";

// Engine protocol v1 against the real engine (WEB-004, spec §14.1): the session's version on every message, a refused hello, and messages
// that break the protocol. Each ends the app's use of the engine for good: the worker is terminated, no new session starts, and the status
// line, a live region that screen readers announce, says what happened in the app's own words; after unsupported_protocol_version it is the
// update prompt, with a button that reloads the page. The unit tests check every kind of violation (tests/unit/engine-client.test.ts);
// these show the app's answer in each browser engine.

const stopped = "The engine stopped. Reload the page to start it again.";
const update = "The app was updated while this page was open. Reload the page to finish the update.";
/** Long enough for the app to have sent anything it was going to send after the last answer. */
const quietMs = 1_000;

/**
 * The console errors that WebKit build 2413 (Playwright 1.66.1) prints after a reload for a script and a stylesheet that carry integrity
 * hashes: it revalidates both files, gets 304 Not Modified, and checks the 304's empty body against the hash ("Content length: (no
 * content)"), while it still runs the script and applies the stylesheet from its cache. Build 2388 (Playwright 1.65.1), Chromium 161 and
 * Firefox 162.0.1 print nothing. A minimal page outside the app (a module script and a stylesheet with integrity hashes, served with an
 * ETag and no-cache, then location.reload()) gives the same messages in WebKit 2413 only, also with a strong ETag or with Cache-Control
 * immutable, and none without the integrity attributes (DEP-2026-12, bayan-web). The messages also name the length that the 304 answer
 * announced ("Expected content length"), which WebKit reports differently on each system for the same answers of the same preview
 * server: 0 on Linux and -1, an unknown length, on macOS (CI on macOS 15, DEP-2026-12). WebKit 2413 prints each message once per page
 * load (measured on Linux, macOS 15 and macOS 26). Exactly these messages, each at most once, for exactly the page's own two files as
 * the page names them and with the length of the system the test runs on, are let through after the reload, and only in WebKit build
 * 2413 (webkitRegressionRevision); every other problem fails the test. With any other build nothing is let through, so a Playwright
 * update that brings another WebKit build ends the allowance by itself: if that build still has the regression, this test fails and the
 * dependency session that takes the update has to look at it again; if not, it removes this function, webkitRegressionRevision and
 * webkitRevision.
 */
function webkitRevalidationMessages(files: {
  script: string;
  scriptHash: string;
  sheet: string;
  sheetHash: string;
}): string[] {
  // Playwright's browsers run on the machine of the test runner, which is Linux or macOS (the supported development platforms).
  const expectedLength = process.platform === "darwin" ? -1 : 0;
  const failed = (kind: string, url: string, hash: string) =>
    `Cannot load ${kind} ${url}. Failed integrity metadata check. Content length: (no content), Expected content length: ${expectedLength}, Expected metadata: ${hash}`;
  return [failed("script", files.script, files.scriptHash), failed("stylesheet", files.sheet, files.sheetHash)].flatMap(
    (message) => [`console error: ${message}`, `console error: Failed to load resource: ${message}`],
  );
}

/**
 * The WebKit build that webkitRevalidationMessages was written for: revision 2413, which Playwright 1.66.1 installs on Linux and on
 * macOS 15 and later (on macOS 14 it installs 2251). A revision is Playwright's own record of a build, in the browsers.json of
 * playwright-core, and names the folder that Playwright keeps the build in and launches it from (webkit-2413). The version that WebKit
 * reports, browser.version(), cannot tell the builds apart: Playwright records 27.2 both for build 2413 and for build 2388 of Playwright
 * 1.65.1.
 */
const webkitRegressionRevision = "2413";

/** The revision of the WebKit build that Playwright launches, from the folder that Playwright's registry keeps the build in. */
function webkitRevision(browser: Browser): string | undefined {
  return /[\\/]webkit-(\d+)[\\/]/.exec(browser.browserType().executablePath())?.[1];
}

/** Waits until the engine's worker is gone: the app terminated it. */
async function expectWorkerTerminated(page: Page): Promise<void> {
  await expect.poll(() => page.workers().length).toBe(0);
}

test("hello offers protocol version 1, names the system the browser runs on, and says that the shell runs in a browser", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, transfer?: Transferable[]) {
      if ((message as { type?: unknown } | null)?.type === "hello") Object.assign(globalThis, { __hello: message });
      return Reflect.apply(post, this, [message, transfer]);
    } as typeof Worker.prototype.postMessage;
  });
  await page.goto("/");
  await waitForDocument(page);
  const { hello, expected } = await page.evaluate(() => {
    // What the browser tells (src/engine/platform.ts): userAgentData where Chromium has it, navigator.platform elsewhere.
    const hint = (navigator as unknown as { userAgentData?: { platform?: string } }).userAgentData?.platform;
    const platform = navigator.platform;
    const expected =
      hint === "macOS" || (hint === undefined && platform.startsWith("Mac"))
        ? "macos"
        : hint === "Windows" || (hint === undefined && platform.startsWith("Win"))
          ? "windows"
          : hint === "Linux" || (hint === undefined && platform.startsWith("Linux"))
            ? "linux"
            : "unexpected";
    return { hello: (globalThis as unknown as { __hello: unknown }).__hello, expected };
  });
  // Playwright's browsers run on the CI's Linux and Mac machines only.
  expect(expected).not.toBe("unexpected");
  expect(hello).toMatchObject({
    v: 1,
    type: "hello",
    payload: { protocol_versions: [1], shell: { name: "bayan-web", platform: expected, runtime: "browser" } },
  });
});

test("after unsupported_protocol_version the app shows the update prompt, announced, with a button that reloads the page", async ({
  page,
  browser,
  browserName,
}) => {
  const problems = await collectProblems(page);
  // An app that offers only protocol version 0, as an old deployment's would: the v1 engine refuses its hello (spec §14.1 item 3).
  await rewriteHello(page, { protocol_versions: [0] });
  await page.goto("/");
  const status = page.locator(".document-status");
  await expect(page.locator(".document-view")).toHaveAttribute("data-engine-state", "failed", { timeout: 30_000 });
  // In the live region, which screen readers announce wherever focus is.
  await expect(status).toHaveAttribute("role", "status");
  await expect(status).toHaveText(update);
  const reload = page.getByRole("button", { name: "Reload the page" });
  await expect(reload).toBeVisible();
  // The engine's use ended: the worker is terminated, and the app sent no new hello and nothing else.
  await expectWorkerTerminated(page);
  await page.waitForTimeout(quietMs);
  expect(await sentTypes(page)).toEqual(["hello"]);
  // Nothing went wrong before the reload.
  expect(await problems()).toEqual([]);
  // The button reloads the page, which is how a browser that holds files of two deployments gets the new ones.
  const files = await page.evaluate(() => {
    const script = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
    const sheet = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href]');
    return { script: script?.src, scriptHash: script?.integrity, sheet: sheet?.href, sheetHash: sheet?.integrity };
  });
  const engineFiles: string[] = [];
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    // A full answer, or a 304 that confirms the browser's copy (Firefox revalidates the engine's files); the app checks either against
    // the hashes built into it before it starts the worker.
    if (path.startsWith("/assets/engine-") && (response.status() === 200 || response.status() === 304)) {
      engineFiles.push(path.replace(/^\/assets\/engine-[0-9a-f]{16}\//, ""));
    }
  });
  await page.evaluate(() => Object.assign(globalThis, { __beforeReload: true }));
  await Promise.all([page.waitForEvent("load"), reload.click()]);
  expect(await page.evaluate(() => "__beforeReload" in globalThis)).toBe(false);
  // The reloaded page ran its script (the app started again, and the engine refused its hello again), applied its stylesheet (only
  // styles.css sets the body's margin to 0 and its font size to 14px) and fetched the engine's files again.
  await expect(page.locator(".document-view")).toHaveAttribute("data-engine-state", "failed", { timeout: 30_000 });
  await expect(status).toHaveText(update);
  expect(
    await page.evaluate(() => {
      const style = getComputedStyle(document.body);
      return { margin: style.margin, fontSize: style.fontSize };
    }),
  ).toEqual({ margin: "0px", fontSize: "14px" });
  await expect
    .poll(() => [...new Set(engineFiles)].sort())
    .toEqual(["bayan-worker.js", "bayan_wasm.js", "bayan_wasm_bg.wasm"]);
  const { script, scriptHash, sheet, sheetHash } = files;
  // An element without the attribute gives undefined or "", and both fail here.
  if (!script || !scriptHash || !sheet || !sheetHash) {
    throw new Error("the page has no module script or no stylesheet with an integrity hash");
  }
  // Only the WebKit build that the allowance was written for gets it.
  const allowed =
    browserName === "webkit" && webkitRevision(browser) === webkitRegressionRevision
      ? webkitRevalidationMessages({ script, scriptHash, sheet, sheetHash })
      : [];
  // The problems since the test began, which were none before the reload: those of the one page load after it.
  const afterReload = await problems();
  // Each allowed message is let through at most once; a second one, like any other problem, fails the test.
  const unused = [...allowed];
  const unexpected = afterReload.filter((problem) => {
    const at = unused.indexOf(problem);
    if (at === -1) return true;
    unused.splice(at, 1);
    return false;
  });
  if (unused.length < allowed.length) {
    test.info().annotations.push({
      type: "known WebKit regression",
      description: `WebKit 2413 reported its failed integrity check of the 304 revalidations of the page's script and stylesheet (${allowed.length - unused.length} of the ${allowed.length} messages let through)`,
    });
  }
  expect(unexpected).toEqual([]);
});

test("after any other refusal of hello the app stops with the stop message, without a new hello or the update prompt", async ({
  page,
}) => {
  const problems = await collectProblems(page);
  // A malformed hello, which the engine refuses with invalid_request: a bug, not something an update or a new session repairs.
  await rewriteHello(page, { protocol_versions: "1" });
  await page.goto("/");
  await expect(page.locator(".document-view")).toHaveAttribute("data-engine-state", "failed", { timeout: 30_000 });
  await expect(page.locator(".document-status")).toHaveText(stopped);
  await expect(page.getByRole("button", { name: "Reload the page" })).toHaveCount(0);
  await expectWorkerTerminated(page);
  await page.waitForTimeout(quietMs);
  expect(await sentTypes(page)).toEqual(["hello"]);
  expect(await problems()).toEqual([]);
});

/** A render.invalidate as the engine sends it, typed with the protocol's types from the pinned engine package (src/engine/protocol.ts). */
const invalidate = (docId: number): EngineEvent<"render.invalidate"> => ({
  v: 1,
  type: "render.invalidate",
  seq: 1_000_000,
  payload: { doc_id: docId, revision: 1_000, regions: [] },
});

/** An overlay.update as the engine sends it. */
const overlay = (docId: number): EngineEvent<"overlay.update"> => ({
  v: 1,
  type: "overlay.update",
  seq: 1_000_000,
  payload: { doc_id: docId, revision: 1_000, caret: null, selection: [], remote: [], highlights: [] },
});

/**
 * Messages from the engine that break the protocol (spec §14.1 item 5), each handed to the app as the engine's worker would send it. Each
 * is built from a message that the protocol's types accept and then broken in the one way its name says, so that the type check holds the
 * rest of it to the protocol and the app refuses it for that reason alone. Large parts are left out here and built in the page
 * (`childrenBuiltInPage`): handing hundreds of thousands of objects from the test to the page takes Playwright longer than a test may run
 * on a slow machine, while the app itself refuses such a tree before it walks it.
 */
const violations: Record<string, (docId: number) => unknown> = {
  "a message of protocol version 0": (docId) => ({ ...invalidate(docId), v: 0 }),
  "an event without seq": (docId) => {
    const { seq: _, ...withoutSeq } = invalidate(docId);
    return withoutSeq;
  },
  "a message that is not an object": () => "render.invalidate",
  "an overlay without its revision": (docId) => {
    const message = overlay(docId);
    const { revision: _, ...withoutRevision } = message.payload;
    return { ...message, payload: withoutRevision };
  },
  // The types accept an engine.error without `restart`, because the engine recovers from some errors; §14.2 has the engine's binding add
  // it to every error with `recoverable: false`, so this one, which leaves it out, breaks the protocol.
  "an engine.error that does not say what follows": () => {
    const error: EngineEvent<"engine.error"> = {
      v: 1,
      type: "engine.error",
      seq: 1_000_000,
      payload: { code: "panic", message_id: "engine-error-panic", recoverable: false, args: {} },
    };
    return error;
  },
  "an accessibility tree with a node of 200,001 children": (docId) => {
    const update: EngineEvent<"a11y.update"> = {
      v: 1,
      type: "a11y.update",
      seq: 1_000_000,
      payload: {
        doc_id: docId,
        changes: [{ kind: "replace", node: { id: 1, role: "document", children: [] } }],
        caret: null,
      },
    };
    return update;
  },
};

/** For these messages, the page gives the node of the first change this many paragraphs as its children before it hands them over. */
const childrenBuiltInPage: Record<string, number> = {
  "an accessibility tree with a node of 200,001 children": 200_001,
};

for (const [what, message] of Object.entries(violations)) {
  test(`${what} ends the engine's use: the stop message, and the worker terminated`, async ({ page }) => {
    await keepWorker(page);
    await page.goto("/");
    await waitForDocument(page);
    const mirror = page.getByTestId("a11y-mirror");
    const docId = await page.evaluate(() => (globalThis as unknown as { __docId: number }).__docId);
    // Playwright hands the message to the page as the page's own objects, as a worker's message would arrive.
    await page.evaluate(
      ({ data, children }) => {
        const change = children > 0 ? (data as EngineEvent<"a11y.update">).payload.changes[0] : undefined;
        if (change !== undefined) {
          change.node.children = Array.from(
            { length: children },
            (_, index): A11yNode => ({ id: 2_000_000 + index, role: "paragraph" }),
          );
        }
        (globalThis as unknown as { __engineWorker: Worker }).__engineWorker.dispatchEvent(
          new MessageEvent("message", { data }),
        );
      },
      { data: message(docId), children: childrenBuiltInPage[what] ?? 0 },
    );
    await expect(page.locator(".document-view")).toHaveAttribute("data-engine-state", "failed");
    await expect(page.locator(".document-status")).toHaveText(stopped);
    await expectWorkerTerminated(page);
    // The session is over: the document is gone from the mirror, and nothing offers to reopen it.
    await expect(mirror.getByRole("heading")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Reopen the document" })).toHaveCount(0);
  });
}
