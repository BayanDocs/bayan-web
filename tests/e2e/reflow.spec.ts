import { expect, type Locator, type Page, test } from "@playwright/test";
import { collectProblems } from "./collect-problems.ts";
import { waitForDocument } from "./document.ts";
import { enablePanics, panic, rewriteHello } from "./engine-failures.ts";
import { bridge, engineText } from "./input-recording.ts";

// The interface in small windows (WEB-REFLOW; WCAG 2.2, success criterion 1.4.10 Reflow, level AA, which axe does not check). A window of
// 1,280 x 1,024 pixels has only 320 x 256 CSS pixels at 400% zoom. From that width up, nothing around the document may be wider than the
// window, so that nobody has to scroll sideways to read or reach a part of the interface, and every control can be seen, used and heard. Up
// to a width of 480 pixels, the interface also leaves the document a part of the window's height. Only the "Pages" region may scroll
// sideways, because pages need both dimensions, which 1.4.10 allows.
//
// The system's own font (system-ui) decides how wide the interface's texts are, so the same windows are another test on each of CI's systems.

/** From 320 pixels in steps up to 640, with the first width beyond each limit of src/styles.css (481 and 640), and a wide window. */
const widths = [...Array.from({ length: 16 }, (_, step) => 320 + 20 * step), 481, 639, 640, 1280];

/** What a window of 1,280 x 1,024 pixels has at 400% zoom, and a maximized one on a screen of 1,920 x 1,080. */
const enlarged = [
  { width: 320, height: 256 },
  { width: 480, height: 237 },
];

async function openWhileStarting(page: Page): Promise<void> {
  // The engine's WebAssembly module never arrives.
  await page.route("**/assets/engine-*/bayan_wasm_bg.wasm", () => {});
  await page.goto("/");
  await expect(page.locator(".document-status")).toHaveText("Starting the engine…");
}

async function openDocument(page: Page): Promise<void> {
  await page.goto("/");
  await waitForDocument(page);
}

/** The message of the Edit group's Paste where the browser would ask for a lasting permission (clipboardReadGate, src/input/clipboard.ts). */
async function openWithLongestMessage(page: Page): Promise<void> {
  // Chromium answers so by itself; Firefox and WebKit, which do not know the permission, are made to.
  await page.addInitScript(() => {
    Permissions.prototype.query = () => Promise.resolve({ state: "prompt" } as PermissionStatus);
  });
  await openDocument(page);
  await page.getByRole("button", { name: "Paste" }).click();
  await expect(page.locator(".document-status")).toContainText("Paste with the keyboard shortcut.", {
    timeout: 30_000,
  });
}

async function openWithOfferToReopen(page: Page): Promise<void> {
  await enablePanics(page);
  await openDocument(page);
  await panic(page);
  await expect(page.getByRole("button", { name: "Reopen the document" })).toBeVisible({ timeout: 30_000 });
  // The Edit group goes while the engine restarts, and comes back with it.
  await expect(page.getByRole("button", { name: "Paste" })).toBeVisible({ timeout: 30_000 });
}

async function openWithUpdatePrompt(page: Page): Promise<void> {
  await rewriteHello(page, { protocol_versions: [0] });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Reload the page" })).toBeVisible({ timeout: 30_000 });
}

/** The states with the shortest and the longest texts, and the least height that the document keeps in the two enlarged windows. */
const states = [
  { looks: "while the engine starts", open: openWhileStarting, documentHeight: 64 },
  { looks: "with the document open", open: openDocument, documentHeight: 64 },
  { looks: "with the longest message", open: openWithLongestMessage, documentHeight: 32 },
  { looks: "with the offer to reopen the document after a failure", open: openWithOfferToReopen, documentHeight: 32 },
  { looks: "with the prompt to reload the page after an update", open: openWithUpdatePrompt, documentHeight: 32 },
];

/** Gives the window a size and waits until the page has it. */
async function resize(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.evaluate(
    async (size) => {
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      while (window.innerWidth !== size.width || window.innerHeight !== size.height) await frame();
    },
    { width, height },
  );
}

/** How much of the document's height is in the window, in CSS pixels. */
function visibleDocumentHeight(page: Page): Promise<number> {
  return page.getByTestId("document-scroller").evaluate((pages) => {
    const { top, bottom } = pages.getBoundingClientRect();
    return Math.min(bottom, window.innerHeight) - Math.max(top, 0);
  });
}

/** Waits until the area has stood still for ten frames, because browsers scroll for a key press over several frames. */
function stopsScrolling(area: Locator): Promise<void> {
  return area.evaluate(async (element) => {
    let position = element.scrollTop;
    for (let still = 0; still < 10; still++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (element.scrollTop === position) continue;
      position = element.scrollTop;
      still = 0;
    }
  });
}

/** Whether the toolbar shows the focused control's ring whole above and below the control. */
function focusRing(control: Locator): Promise<string> {
  return control.evaluate((element) => {
    const { outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(element);
    const toolbar = element.closest('[role="toolbar"]');
    if (outlineStyle === "none" || toolbar === null) return "missing";
    const ring = Number.parseFloat(outlineWidth) + Number.parseFloat(outlineOffset);
    const { top, bottom } = element.getBoundingClientRect();
    const above = toolbar.getBoundingClientRect().top + toolbar.clientTop;
    const hidden = Math.max(above - (top - ring), bottom + ring - (above + toolbar.clientHeight));
    return hidden > 1 ? `cut off by ${Math.round(hidden)} pixels` : "whole";
  });
}

/**
 * What is wrong with the interface's layout in the window as it is, one line for each fault:
 * - an element that reaches beyond a side of the window, or whose content is wider than itself, so that it scrolls sideways or is cut off;
 * - an element that cuts off content higher than itself;
 * - a control that stands neither further along the row of the one before it nor below it, although the Tab key and screen readers come to
 *   it next;
 * - a control that scrolling does not bring whole into the window, or that something else covers where a mouse or a finger would press it.
 * Left out are what the "Pages" region holds, and what only assistive technology gets, which is clipped to nothing.
 */
function layoutFaults(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    // The canvases follow a change of the layout only once the next frame is laid out (ResizeObserver in document-controller.ts).
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const width = document.documentElement.clientWidth;
    const pages = document.querySelector('[data-testid="document-scroller"]');
    const seen = [...document.querySelectorAll("*")].filter((element) => {
      if (element !== pages && pages?.contains(element)) return false;
      for (let at: Element | null = element; at !== null; at = at.parentElement) {
        if (getComputedStyle(at).clipPath === "inset(50%)") return false;
      }
      return true;
    });
    for (const element of seen) element.scrollTop = 0;
    const faults: string[] = [];
    const report = (element: Element | undefined, fault: string) => {
      const text = element?.textContent?.trim().replace(/\s+/g, " ").slice(0, 24);
      const name = `${element?.localName}.${element?.getAttribute("class")} "${text}"`;
      faults.push(`${window.innerWidth} x ${window.innerHeight}: ${name} ${fault}`);
    };

    for (const element of seen) {
      const { left, right } = element.getBoundingClientRect();
      if (left < -1 || right > width + 1) {
        report(element, `reaches from ${Math.round(left)} to ${Math.round(right)}`);
      }
      // An inline element has no size of its own to outgrow: its clientWidth is 0, and Firefox gives it its text's width as scrollWidth.
      if (getComputedStyle(element).display === "inline") continue;
      const { clientWidth, clientHeight, scrollWidth, scrollHeight } = element;
      if (scrollWidth > clientWidth + 1 && element !== pages) {
        report(element, `is ${clientWidth} wide, its content ${scrollWidth}`);
      }
      if (scrollHeight > clientHeight + 1 && ["hidden", "clip"].includes(getComputedStyle(element).overflowY)) {
        report(element, `is ${clientHeight} high and cuts off its content of ${scrollHeight}`);
      }
    }

    // The theme switch's own element is clipped to nothing; its label is what one sees and presses.
    const controls = seen.filter((element) =>
      element.matches("a[href], button, label, input, select, textarea, [tabindex]"),
    );
    controls.forEach((control, index) => {
      const previous = controls[index - 1];
      if (previous === undefined) return;
      const box = control.getBoundingClientRect();
      const before = previous.getBoundingClientRect();
      // What an area scrolls out of sight still has its box, which then lies over whatever stands below the area.
      let bottom = before.bottom;
      for (let at = previous.parentElement; at !== null && !at.contains(control); at = at.parentElement) {
        if (getComputedStyle(at).overflowY !== "visible") bottom = Math.min(bottom, at.getBoundingClientRect().bottom);
      }
      const further = box.left >= before.right - 1 && box.bottom > before.top + 1;
      if (!further && box.top < bottom - 1) report(control, "does not follow the control before it");
    });
    for (const control of controls) {
      control.scrollIntoView({ block: "nearest", inline: "nearest" });
      const { left, right, top, bottom } = control.getBoundingClientRect();
      // Two opposite corners, just inside the rounded ones of the buttons, and the middle: outside the window, there is no element.
      const points = [
        [left + 2, top + 2],
        [(left + right) / 2, (top + bottom) / 2],
        [right - 2, bottom - 2],
      ] as const;
      if (!points.every(([x, y]) => control.contains(document.elementFromPoint(x, y)))) {
        report(control, "cannot be brought whole into the window and pressed");
      }
    }
    return faults;
  });
}

test.use({ viewport: { width: 320, height: 256 } });
// As long as WebKit's tests have (playwright.config.ts): most tests here lay the app out some twenty times after the engine has started.
test.describe.configure({ timeout: 90_000 });

for (const { looks, open, documentHeight } of states) {
  test(`from 320 pixels up, the interface is never wider than the window and loses no control ${looks}`, async ({
    page,
  }) => {
    const problems = await collectProblems(page);
    await open(page);
    const faults: string[][] = [];
    for (const { width, height } of enlarged) {
      await resize(page, width, height);
      const kept = await visibleDocumentHeight(page);
      expect.soft(kept, `the document's height at ${width} x ${height}`).toBeGreaterThanOrEqual(documentHeight);
      faults.push(await layoutFaults(page));
    }
    // Lower still, the toolbar scrolls where the document keeps its least height, and its last controls start out of sight.
    await resize(page, 320, 200);
    faults.push(await layoutFaults(page));
    // What a screen reader gets, with the name and the state of every control, is the same at every width.
    const accessible = await page.locator("body").ariaSnapshot();
    for (const width of widths) {
      await resize(page, width, 720);
      faults.push(await layoutFaults(page));
      expect(await page.locator("body").ariaSnapshot(), `at a width of ${width} pixels`).toBe(accessible);
    }
    expect(faults.flat()).toEqual([]);
    expect(await problems()).toEqual([]);
  });
}

test("in a window too low for everything, scrolling and the Tab key reach what does not fit, and the document keeps its part", async ({
  page,
  browserName,
}) => {
  const problems = await collectProblems(page);
  await openWithLongestMessage(page);
  await resize(page, 320, 200);
  expect(await visibleDocumentHeight(page)).toBeGreaterThanOrEqual(32);
  const toolbar = page.getByRole("toolbar", { name: "Document tools" });
  const hiddenOfMessage = () =>
    page.locator(".document-status").evaluate((message) => {
      const toolbar = message.closest('[role="toolbar"]')?.getBoundingClientRect();
      return Math.round(message.getBoundingClientRect().bottom - (toolbar?.bottom ?? 0));
    });
  expect(await hiddenOfMessage(), "pixels of the message below the toolbar's lower edge").toBeGreaterThan(0);
  // The arrow keys scroll what holds the focused control, in each browser by another amount. They stay down for a moment, as under a
  // finger: on macOS, WebKit starts to scroll with the next frame, and not at all when the key is up again by then. Every scroll has to end
  // before the next step: when the focus moves during it, Chromium scrolls the new control into sight and then still adds the rest.
  await page.getByRole("button", { name: "Zoom in" }).focus();
  await expect
    .poll(
      async () => {
        await page.keyboard.press("ArrowDown", { delay: 100 });
        await stopsScrolling(toolbar);
        return hiddenOfMessage();
      },
      { timeout: 30_000 },
    )
    .toBeLessThanOrEqual(0);

  // The Tab key brings a control into sight together with its focus ring, forwards and back. The toolbar shows 40 pixels of its rows here,
  // whatever the font: one row of controls, and too little of the next for Firefox, which leaves a control where it is once most of it shows.
  await resize(page, 320, 240 - (await toolbar.evaluate((element) => element.clientHeight)));
  await toolbar.getByRole("button", { name: "Cut" }).focus();
  // WebKit, like Safari, gives buttons focus with Option+Tab only (tabTo in smoke.spec.ts).
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  for (const [key, names] of [
    [tab, ["Copy", "Paste", "Zoom out", "Zoom in"]],
    [`Shift+${tab}`, ["Zoom out", "Paste", "Copy", "Cut"]],
  ] as const) {
    for (const name of names) {
      await page.keyboard.press(key);
      const control = toolbar.getByRole("button", { name });
      await expect(control).toBeFocused();
      await expect.poll(() => focusRing(control), { message: `${name}, with ${key}`, timeout: 30_000 }).toBe("whole");
    }
  }

  // Not even the title bar and the ribbon fit now: the page itself scrolls down, and the toolbar still shows a row of its controls whole.
  await resize(page, 320, 60);
  for (const part of [
    page.getByTestId("ribbon").getByText("Ribbon"),
    page.getByRole("button", { name: "Zoom in" }),
    page.getByRole("region", { name: "Pages" }),
  ]) {
    await part.scrollIntoViewIfNeeded();
    await expect(part).toBeInViewport({ ratio: 1 });
    // A trial does everything but the click: it fails when something else covers the middle.
    await part.click({ trial: true, timeout: 30_000 });
  }
  expect(await problems()).toEqual([]);
});

test.describe("with a touch screen", () => {
  test.use({ hasTouch: true });

  test("at 320 x 256, the controls work with the keyboard, by touch and with the mouse, and the document takes text", async ({
    page,
    browserName,
  }) => {
    const problems = await collectProblems(page);
    await openDocument(page);
    const darkTheme = page.getByRole("switch", { name: "Dark theme" });
    const zoomIn = page.getByRole("button", { name: "Zoom in" });
    const level = page.getByRole("status", { name: "Zoom" });
    for (const control of [
      page.getByRole("link", { name: "Licenses (opens in a new tab)", exact: true }),
      page.getByRole("link", { name: "Engine licenses (opens in a new tab)", exact: true }),
      darkTheme,
      page.getByRole("button", { name: "Cut" }),
      page.getByRole("button", { name: "Copy" }),
      page.getByRole("button", { name: "Paste" }),
      page.getByRole("button", { name: "Zoom out" }),
      zoomIn,
      page.getByRole("region", { name: "Pages" }),
    ]) {
      // WebKit, like Safari, gives links and buttons focus with Option+Tab only (tabTo in smoke.spec.ts).
      await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
      await expect(control).toBeFocused();
      if (control === darkTheme) await page.keyboard.press("Space");
      if (control === zoomIn) await page.keyboard.press("Enter");
    }
    await expect(darkTheme).toBeChecked();
    await expect(level).toHaveText("110%");

    await page.getByText("Dark theme").tap();
    await expect(darkTheme).not.toBeChecked();
    await page.getByRole("button", { name: "Zoom out" }).tap();
    await expect(level).toHaveText("100%");

    await page.getByText("Dark theme").click();
    await expect(darkTheme).toBeChecked();
    await zoomIn.click();
    await expect(level).toHaveText("110%");

    await page.getByTestId("document-scroller").click();
    await expect(bridge(page)).toBeFocused();
    await page.keyboard.type("word");
    await expect.poll(() => engineText(page), { timeout: 30_000 }).toBe("word");
    expect(await problems()).toEqual([]);
  });
});

test("control: an element too wide for the window, one that scrolls sideways by itself, and a wrong order are faults", async ({
  page,
}) => {
  await openWhileStarting(page);
  expect(await layoutFaults(page), "before anything is added").toEqual([]);
  // Made with DOM methods only, as the Content Security Policy and Trusted Types ask.
  const add = (text: string, style: Record<string, string>) =>
    page.getByTestId("ribbon").evaluate(
      (ribbon, added) => {
        const element = document.createElement("div");
        element.textContent = added.text;
        Object.assign(element.style, added.style);
        ribbon.replaceChildren(element);
      },
      { text, style },
    );
  await add("Too wide", { width: "400px" });
  expect(await layoutFaults(page)).toContainEqual(expect.stringMatching(/"Too wide" reaches from \d+ to 4\d\d$/));
  await add("Scrolls sideways ".repeat(10), { width: "200px", overflowX: "auto", whiteSpace: "nowrap" });
  expect(await layoutFaults(page)).toEqual([
    expect.stringMatching(/"Scrolls sideways .* is 200 wide, its content \d+$/),
  ]);
  await add("Fits", { display: "inline" });
  await page.getByRole("button", { name: "Zoom out" }).evaluate((button: HTMLElement) => {
    button.style.order = "1";
  });
  expect(await layoutFaults(page)).toEqual([expect.stringMatching(/"Zoom in" does not follow the control before it$/)]);
});
