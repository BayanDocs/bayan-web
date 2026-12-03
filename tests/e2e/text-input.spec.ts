import { expect, type Page, test } from "@playwright/test";
import { collectProblems } from "./collect-problems.ts";
import {
  bridge,
  bridgeSelection,
  editableNode,
  engineText,
  openAndFocus,
  recordInput,
  sentInput,
  withoutEditContext,
} from "./input-recording.ts";

// WEB-005 AC-1 and AC-2 (engine protocol §14.4): a replacement through EditContext or through beforeinput reaches the engine as one
// input.text with replace and changes exactly that range, characters outside the Basic Multilingual Plane included; and a selection made
// in the bridge's element, as a screen reader or the user makes it, reaches the engine as input.select, after which the element shows the
// engine's selection. Each test runs through the bridge that its browser uses: EditContext in Chromium, and the hidden text area in
// Firefox and WebKit, and in Chromium too where a test takes EditContext away.
//
// Where no browser API produces an edit, the test dispatches the event the browser would: a system's replacement in a text area
// (beforeinput's insertReplacementText, for which the browser first selects the range) and in an EditContext (a textupdate outside a
// composition). Chromium's DevTools protocol drives a real input method's reconversion, which composes in place of a range.

/** The text "a😀b": the emoji is the code units 1 and 2. */
const withEmoji = "a\u{1F600}b";

/** The engine's selection as the bridge shows it once it settles on `expected`. */
async function expectSelection(page: Page, expected: { anchor: number; focus: number }): Promise<void> {
  await expect.poll(() => bridgeSelection(page)).toEqual(expected);
}

/** Types the text with the keyboard (a character no key types, such as the emoji, as Playwright inserts it), and waits for the engine. */
async function typeText(page: Page, text: string): Promise<void> {
  await page.keyboard.type(text);
  await expect.poll(() => engineText(page)).toBe(text);
}

for (const bridgeKind of ["hidden-element", "edit-context"] as const) {
  const name = bridgeKind === "edit-context" ? "EditContext" : "the hidden text area";

  test(`a selection made in ${name} reaches the engine as input.select, and the element shows the engine's selection afterwards`, async ({
    page,
    browserName,
  }) => {
    test.skip(bridgeKind === "edit-context" && browserName !== "chromium", "only Chromium has EditContext");
    if (bridgeKind === "hidden-element" && browserName === "chromium") await withoutEditContext(page);
    const problems = await collectProblems(page);
    await recordInput(page);
    await openAndFocus(page);
    await expect(page.locator(".document-view")).toHaveAttribute("data-input-bridge", bridgeKind);
    await typeText(page, "hello");
    const before = (await sentInput(page)).length;
    // A screen reader selects "ell" backwards, from 4 to 1, in the element that holds the editable text.
    await bridge(page).evaluate((element, kind) => {
      if (kind === "hidden-element") (element as HTMLTextAreaElement).setSelectionRange(1, 4, "backward");
      else {
        const text = element.firstChild as Text;
        document.getSelection()?.setBaseAndExtent(text, 4, text, 1);
      }
    }, bridgeKind);
    await expect
      .poll(async () => (await sentInput(page)).slice(before))
      .toEqual([
        {
          type: "input.select",
          anchor: { node: editableNode, offset: 4 },
          focus: { node: editableNode, offset: 1 },
        },
      ]);
    await expectSelection(page, { anchor: 4, focus: 1 });
    // The engine extends its selection with Shift and the arrows (CORE-014): the element shows the engine's new selection.
    await page.keyboard.press("Shift+ArrowRight");
    await expectSelection(page, { anchor: 4, focus: 2 });
    // Typing replaces the engine's selection, "ll"; it goes without a range, in place of the engine's selection.
    await page.keyboard.type("Y");
    await expect.poll(() => engineText(page)).toBe("heYo");
    await expectSelection(page, { anchor: 3, focus: 3 });
    const sent = (await sentInput(page)).slice(before);
    expect(sent.filter((message) => message.type === "input.text")).toEqual([{ type: "input.text", text: "Y" }]);
    // The selections the engine sent back and the element showed were never sent again.
    expect(sent.filter((message) => message.type === "input.select").length).toBe(1);
    expect(await problems()).toEqual([]);
  });

  test(`the engine's caret stays where it is when ${name} gets keyboard focus again`, async ({ page, browserName }) => {
    test.skip(bridgeKind === "edit-context" && browserName !== "chromium", "only Chromium has EditContext");
    if (bridgeKind === "hidden-element" && browserName === "chromium") await withoutEditContext(page);
    await recordInput(page);
    await openAndFocus(page);
    await typeText(page, "hello");
    for (let step = 0; step < 3; step += 1) await page.keyboard.press("ArrowLeft");
    await expectSelection(page, { anchor: 2, focus: 2 });
    // WebKit puts a text area's caret at its start when it gains focus, and Chromium the DOM selection at an EditContext element's start;
    // neither is the user's selection, and the engine's caret must not move to the start with it.
    await page.getByRole("button", { name: "Zoom in" }).focus();
    await bridge(page).focus();
    await expectSelection(page, { anchor: 2, focus: 2 });
    await page.keyboard.type("X");
    await expect.poll(() => engineText(page)).toBe("heXllo");
    expect((await sentInput(page)).filter((message) => message.type === "input.select")).toEqual([]);
  });
}

test("a replacement through beforeinput reaches the engine as one input.text with replace and changes exactly that range", async ({
  page,
  browserName,
}) => {
  if (browserName === "chromium") await withoutEditContext(page);
  const problems = await collectProblems(page);
  await recordInput(page);
  await openAndFocus(page);
  await expect(page.locator(".document-view")).toHaveAttribute("data-input-bridge", "hidden-element");
  await typeText(page, withEmoji);
  const before = (await sentInput(page)).length;
  // A system's replacement of the emoji: the browser selects its range, then announces the replacement (a text area has no target
  // ranges, measured in all three engines, so the selection is the range).
  await bridge(page).evaluate((element) => {
    const area = element as HTMLTextAreaElement;
    area.setSelectionRange(1, 3);
    area.dispatchEvent(
      new InputEvent("beforeinput", { inputType: "insertReplacementText", data: "x", bubbles: true, cancelable: true }),
    );
  });
  await expect.poll(() => engineText(page)).toBe("axb");
  await expectSelection(page, { anchor: 2, focus: 2 });
  expect((await sentInput(page)).slice(before)).toEqual([
    { type: "input.text", text: "x", replace: { node: editableNode, start: 1, end: 3 } },
  ]);
  expect(await problems()).toEqual([]);
});

test("a replacement through EditContext's update range reaches the engine as one input.text with replace and changes exactly that range", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "only Chromium has EditContext");
  const problems = await collectProblems(page);
  await recordInput(page);
  await openAndFocus(page);
  await expect(page.locator(".document-view")).toHaveAttribute("data-input-bridge", "edit-context");
  await typeText(page, withEmoji);
  const before = (await sentInput(page)).length;
  // A system's replacement of the emoji outside a composition, as macOS's accent menu makes one: the update the browser reports.
  const dispatch = (start: number, end: number, text: string) =>
    bridge(page).evaluate(
      (element, [rangeStart, rangeEnd, value]) => {
        const context = (element as HTMLElement & { editContext: EventTarget }).editContext;
        const init = {
          updateRangeStart: rangeStart,
          updateRangeEnd: rangeEnd,
          text: value,
          selectionStart: Number(rangeStart) + String(value).length,
          selectionEnd: Number(rangeStart) + String(value).length,
        };
        const TextUpdate = (globalThis as unknown as { TextUpdateEvent: new (type: string, init: object) => Event })
          .TextUpdateEvent;
        context.dispatchEvent(new TextUpdate("textupdate", init));
      },
      [start, end, text] as const,
    );
  await dispatch(1, 3, "x");
  await expect.poll(() => engineText(page)).toBe("axb");
  await expectSelection(page, { anchor: 2, focus: 2 });
  // A deletion by the system, an update with no text: input.text with empty text and the range.
  await dispatch(0, 1, "");
  await expect.poll(() => engineText(page)).toBe("xb");
  expect((await sentInput(page)).slice(before)).toEqual([
    { type: "input.text", text: "x", replace: { node: editableNode, start: 1, end: 3 } },
    { type: "input.text", text: "", replace: { node: editableNode, start: 0, end: 1 } },
  ]);
  expect(await problems()).toEqual([]);
});

test("a deletion of exactly the engine's selection through EditContext reaches the engine with its range and deletes the text (Chromium editing command)", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "only Chromium has EditContext, and a DevTools protocol that sends editing commands",
  );
  const problems = await collectProblems(page);
  await recordInput(page);
  await openAndFocus(page);
  await expect(page.locator(".document-view")).toHaveAttribute("data-input-bridge", "edit-context");
  await typeText(page, "hello");
  // "ell", selected with the keys the engine handles (Shift and the arrows extend its selection, CORE-014), which the bridge then shows.
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  for (let step = 0; step < 3; step += 1) await page.keyboard.press("Shift+ArrowRight");
  await expectSelection(page, { anchor: 1, focus: 4 });
  const before = (await sentInput(page)).length;
  // A key that carries the platform's deleteBackward editing command, as Ctrl+H does on macOS, and that no entry of the manifest takes:
  // the browser applies the command to the EditContext, which reports the deletion of exactly the selection. Empty text without a range
  // would change nothing (§14.4), so the deletion goes with its range.
  const session = await page.context().newCDPSession(page);
  await session.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "F24",
    code: "F24",
    windowsVirtualKeyCode: 135,
    commands: ["deleteBackward"],
  });
  await session.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F24", code: "F24", windowsVirtualKeyCode: 135 });
  await expect.poll(() => engineText(page)).toBe("ho");
  expect((await sentInput(page)).slice(before)).toEqual([
    { type: "input.text", text: "", replace: { node: editableNode, start: 1, end: 4 } },
  ]);
  expect(await problems()).toEqual([]);
});

test("an input method's reconversion through EditContext composes in place of its range (Chromium input-method emulation)", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "only Chromium's DevTools protocol can emulate an input method");
  await recordInput(page);
  await openAndFocus(page);
  await typeText(page, withEmoji);
  const before = (await sentInput(page)).length;
  const session = await page.context().newCDPSession(page);
  // The input method reconverts the emoji: its composition replaces the code units 1 to 3, and then commits.
  await session.send("Input.imeSetComposition", {
    text: "x",
    selectionStart: 1,
    selectionEnd: 1,
    replacementStart: 1,
    replacementEnd: 3,
  });
  await session.send("Input.insertText", { text: "x" });
  await expect.poll(() => engineText(page)).toBe("axb");
  const sent = (await sentInput(page)).slice(before);
  // The engine composes in place of its selection, so the range is selected first; the old text does not stay next to the new.
  expect(sent[0]).toEqual({
    type: "input.select",
    anchor: { node: editableNode, offset: 1 },
    focus: { node: editableNode, offset: 3 },
  });
  expect(sent[1]).toEqual({ type: "input.composition", phase: "start", text: "" });
  expect(sent.at(-1)).toEqual({ type: "input.text", text: "x" });
});
