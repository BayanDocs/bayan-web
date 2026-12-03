import { expect, type Page, test } from "@playwright/test";
import type { EngineReplyOk } from "../../src/engine/protocol.ts";
import { collectProblems } from "./collect-problems.ts";
import { bridge, engineText, openAndFocus, recordInput, type SentInput, sentInput } from "./input-recording.ts";

// WEB-005 AC-3 (engine protocol §14.5): paste sends input.paste with the raw bytes of the formats both sides list, and copy and cut write
// the engine's items to the clipboard, through the browser's own clipboard actions, with the real keys (Mod+C, Mod+X and Mod+V, which
// the shell keeps, §14.3). Copy and cut write with navigator.clipboard.write and promised data during the event; paste reads the paste
// event's clipboardData. Chromium needs the clipboard permissions, which Playwright grants; Firefox and WebKit write during the user's
// action without them.
//
// The tests share the browser's clipboard, so they run one after another in each browser.
test.describe.configure({ mode: "serial" });

/** Grants Chromium the clipboard permissions it asks for; Firefox and WebKit have none to grant. */
async function allowClipboard(page: Page, browserName: string): Promise<void> {
  if (browserName === "chromium") await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
}

/** The text's UTF-8 bytes, as the shell sends them (§14.5). */
const utf8 = (text: string) => Array.from(new TextEncoder().encode(text));

/** Types "hello" and selects "ell" with the keys the engine handles (Shift and the arrows extend its selection, CORE-014). */
async function selectEll(page: Page): Promise<void> {
  await page.keyboard.type("hello");
  await expect.poll(() => engineText(page)).toBe("hello");
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  for (let step = 0; step < 3; step += 1) await page.keyboard.press("Shift+ArrowRight");
  await expect
    .poll(() =>
      bridge(page).evaluate((element) =>
        element instanceof HTMLTextAreaElement
          ? [element.selectionStart, element.selectionEnd]
          : [document.getSelection()?.anchorOffset, document.getSelection()?.focusOffset],
      ),
    )
    .toEqual([1, 4]);
}

/**
 * Records how each of the page's navigator.clipboard.write calls ends, "written" or "refused", in the order they were made. The browser
 * writes only once the engine has answered clipboard.copy, after the copy event, so a test that pastes what it copied first waits for
 * the write: on CI's macOS runners a paste right after the copy read the clipboard before the write had finished.
 */
async function recordClipboardWrites(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const writes: string[] = [];
    Object.assign(globalThis, { __clipboardWrites: writes });
    const write = Clipboard.prototype.write;
    Clipboard.prototype.write = function (this: Clipboard, items: ClipboardItems) {
      const index = writes.push("pending") - 1;
      const written = Reflect.apply(write, this, [items]) as Promise<void>;
      written.then(
        () => {
          writes[index] = "written";
        },
        () => {
          writes[index] = "refused";
        },
      );
      return written;
    };
  });
}

/** How the page's clipboard writes have ended so far (recordClipboardWrites). */
function clipboardWrites(page: Page): Promise<string[]> {
  return page.evaluate(() => [...(globalThis as unknown as { __clipboardWrites: string[] }).__clipboardWrites]);
}

/** The clipboard messages sent since `from`. */
async function clipboardMessages(page: Page, from: number): Promise<SentInput[]> {
  return (await sentInput(page))
    .slice(from)
    .filter((message) => message.type === "clipboard.copy" || message.type === "input.paste");
}

test("copy writes the engine's selection to the clipboard, and paste sends the clipboard's bytes back", async ({
  page,
  browserName,
}) => {
  const problems = await collectProblems(page);
  await allowClipboard(page, browserName);
  await recordInput(page);
  await recordClipboardWrites(page);
  await openAndFocus(page);
  await selectEll(page);
  const from = (await sentInput(page)).length;
  await page.keyboard.press("ControlOrMeta+C");
  await expect.poll(() => clipboardMessages(page, from)).toEqual([{ type: "clipboard.copy", cut: false }]);
  await expect.poll(() => clipboardWrites(page)).toEqual(["written"]);
  // Copying changes nothing; pasting at the end inserts the engine's bytes, read back from the clipboard.
  await page.keyboard.press("End");
  await page.keyboard.press("ControlOrMeta+V");
  await expect.poll(() => engineText(page)).toBe("helloell");
  expect(await clipboardMessages(page, from)).toEqual([
    { type: "clipboard.copy", cut: false },
    { type: "input.paste", items: [{ mime: "text/plain", bytes: utf8("ell") }] },
  ]);
  expect(await problems()).toEqual([]);
});

test("cut writes the engine's selection to the clipboard and the engine deletes it", async ({ page, browserName }) => {
  const problems = await collectProblems(page);
  await allowClipboard(page, browserName);
  await recordInput(page);
  await recordClipboardWrites(page);
  await openAndFocus(page);
  await selectEll(page);
  const from = (await sentInput(page)).length;
  await page.keyboard.press("ControlOrMeta+X");
  await expect.poll(() => engineText(page)).toBe("ho");
  await expect.poll(() => clipboardWrites(page)).toEqual(["written"]);
  await page.keyboard.press("End");
  await page.keyboard.press("ControlOrMeta+V");
  await expect.poll(() => engineText(page)).toBe("hoell");
  expect(await clipboardMessages(page, from)).toEqual([
    { type: "clipboard.copy", cut: true },
    { type: "input.paste", items: [{ mime: "text/plain", bytes: utf8("ell") }] },
  ]);
  expect(await problems()).toEqual([]);
});

test("copy and cut with nothing selected leave the clipboard as it was, and delete nothing", async ({
  page,
  browserName,
}) => {
  await allowClipboard(page, browserName);
  await recordInput(page);
  await recordClipboardWrites(page);
  await openAndFocus(page);
  await selectEll(page);
  await page.keyboard.press("ControlOrMeta+C");
  await expect.poll(() => clipboardWrites(page)).toEqual(["written"]);
  await page.keyboard.press("End");
  const from = (await sentInput(page)).length;
  // The engine answers both with no items: the promised data is refused, the browser refuses both writes, and it keeps the clipboard's
  // content.
  await page.keyboard.press("ControlOrMeta+C");
  await page.keyboard.press("ControlOrMeta+X");
  await expect
    .poll(() => clipboardMessages(page, from))
    .toEqual([
      { type: "clipboard.copy", cut: false },
      { type: "clipboard.copy", cut: true },
    ]);
  await expect.poll(() => clipboardWrites(page)).toEqual(["written", "refused", "refused"]);
  await page.keyboard.press("ControlOrMeta+V");
  await expect.poll(() => engineText(page)).toBe("helloell");
});

test("hello lists the clipboard formats the browser can exchange as bytes: plain text, HTML and PNG images", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, transfer?: Transferable[]) {
      const hello = message as { type?: unknown; payload?: { capabilities?: { clipboard_formats?: unknown } } };
      if (hello.type === "hello")
        Object.assign(globalThis, { __formats: hello.payload?.capabilities?.clipboard_formats });
      return Reflect.apply(post, this, [message, transfer]);
    } as typeof Worker.prototype.postMessage;
  });
  await openAndFocus(page);
  expect(await page.evaluate(() => (globalThis as unknown as { __formats: unknown }).__formats)).toEqual([
    "text/plain",
    "text/html",
    "image/png",
  ]);
});

test("an image on the clipboard reaches an engine that reads images as the bytes the browser gives, unchanged", async ({
  page,
}) => {
  // A stand-in for an engine that reads PNG images as well: its welcome lists image/png after text/plain. The pinned engine's worker
  // host copies into the engine only the formats it reads, so the image goes no further than the worker host.
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: unknown, transfer?: Transferable[]) {
      if ((message as { worker?: unknown } | null)?.worker === "init") {
        this.addEventListener("message", (event: MessageEvent<unknown>) => {
          const data = event.data as { __standIn?: boolean; type?: unknown } | null;
          if (data?.type !== "welcome" || data.__standIn === true) return;
          event.stopImmediatePropagation();
          const welcome = event.data as EngineReplyOk<"hello">;
          const payload = { ...welcome.payload, clipboard_formats: ["text/plain", "image/png"] };
          this.dispatchEvent(new MessageEvent("message", { data: { ...welcome, payload, __standIn: true } }));
        });
      }
      return Reflect.apply(post, this, [message, transfer]);
    } as typeof Worker.prototype.postMessage;
  });
  await recordInput(page);
  await openAndFocus(page);
  const png = [137, 80, 78, 71, 13, 10, 26, 10, 0, 255];
  await bridge(page).evaluate((element, bytes) => {
    const data = new DataTransfer();
    data.setData("text/plain", "caption");
    data.setData("text/html", "<img alt=caption>");
    data.items.add(new File([new Uint8Array(bytes)], "image.png", { type: "image/png" }));
    // Firefox drops clipboardData from a ClipboardEvent a page creates, so the data is attached to the event directly.
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: data });
    element.dispatchEvent(event);
  }, png);
  await expect.poll(() => engineText(page)).toBe("caption");
  // In the engine's order, the formats both sides list; HTML, which the stand-in does not list, stays behind.
  expect((await sentInput(page)).filter((message) => message.type === "input.paste")).toEqual([
    {
      type: "input.paste",
      items: [
        { mime: "text/plain", bytes: utf8("caption") },
        { mime: "image/png", bytes: png },
      ],
    },
  ]);
});

test("the Edit group's Cut, Copy and Paste do what the keys do, with the manifest's labels, and give keyboard focus back to the document", async ({
  page,
  browserName,
}) => {
  const problems = await collectProblems(page);
  await allowClipboard(page, browserName);
  await recordInput(page);
  await recordClipboardWrites(page);
  await openAndFocus(page);
  // The session manifest's commands with a shell_action, in its order (spec §14.3), as the toolbar's Edit group.
  const edit = page.getByRole("toolbar", { name: "Document tools" }).getByRole("group", { name: "Edit" });
  await expect(edit.getByRole("button")).toHaveText(["Cut", "Copy", "Paste"]);
  await selectEll(page);
  const from = (await sentInput(page)).length;
  await edit.getByRole("button", { name: "Copy" }).click();
  await expect(bridge(page)).toBeFocused();
  await expect.poll(() => clipboardWrites(page)).toEqual(["written"]);
  await page.keyboard.press("End");
  // Paste has no paste event to read: it asks the browser with navigator.clipboard.read(). Chromium (with the permission) and Firefox
  // (for what the page itself copied) give the clipboard; Playwright's WebKit refuses, as Safari does unless the user confirms, and the
  // status line points to the keyboard, whose paste needs no permission.
  await edit.getByRole("button", { name: "Paste" }).click();
  await expect(bridge(page)).toBeFocused();
  if (browserName === "webkit") {
    await expect(page.locator(".document-status")).toHaveText(
      "The browser did not let the app read the clipboard. Paste with the keyboard shortcut instead.",
    );
    await page.keyboard.press("ControlOrMeta+V");
  }
  await expect.poll(() => engineText(page)).toBe("helloell");
  // Cut from the keyboard: with focus on the button, Enter presses it.
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  for (let step = 0; step < 3; step += 1) await page.keyboard.press("Shift+ArrowRight");
  await edit.getByRole("button", { name: "Cut" }).focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => engineText(page)).toBe("hoell");
  await expect(bridge(page)).toBeFocused();
  expect(await clipboardMessages(page, from)).toEqual([
    { type: "clipboard.copy", cut: false },
    { type: "input.paste", items: [{ mime: "text/plain", bytes: utf8("ell") }] },
    { type: "clipboard.copy", cut: true },
  ]);
  expect(await problems()).toEqual([]);
});
