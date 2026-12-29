import { expect, type Locator, type Page, test } from "@playwright/test";
import { collectProblems } from "./collect-problems.ts";
import { waitForDocument } from "./document.ts";

test("the application frame loads with no CSP violations or errors", async ({ page }) => {
  const problems = await collectProblems(page);
  await page.goto("/");

  await expect(page).toHaveTitle("BayanDocs");
  await expect(page.getByRole("region", { name: "Ribbon" })).toBeVisible();
  await expect(page.getByRole("main", { name: "Document" })).toBeVisible();
  await expect(page.getByRole("switch", { name: "Dark theme" })).toBeVisible();
  // The engine starts, opens its mock document and draws its first tiles without a violation either.
  await waitForDocument(page);

  expect(await problems()).toEqual([]);
});

// Regression test: merely reading window.localStorage throws a SecurityError when the user blocks sites from saving data,
// and the app used to render a blank page.
test("the app works when the browser blocks site storage", async ({ page }) => {
  const problems = await collectProblems(page);
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
  });
  await page.goto("/");

  await expect(page.getByRole("region", { name: "Ribbon" })).toBeVisible();
  await expect(page.getByRole("main", { name: "Document" })).toBeVisible();
  const darkTheme = page.getByRole("switch", { name: "Dark theme" });
  await expect(darkTheme).toBeVisible();
  // The switch still works; the choice just is not remembered.
  const before = await page.locator("html").getAttribute("data-theme");
  await page.getByText("Dark theme").click();
  await expect(page.locator("html")).not.toHaveAttribute("data-theme", before ?? "");

  expect(await problems()).toEqual([]);
});

/**
 * Opens the app with its document, follows the title bar's link to licence notices named `name` with `follow` (a click, unless a test
 * says otherwise), and returns the tab it opened. The notices open in a new tab, so that following the link never leaves the editor and
 * its unsaved work (bayan-web#2): the app's tab stays as it was, not even reloaded, and the new tab has no handle on it (noopener). The
 * link says that it opens a new tab twice, as WCAG technique G201 asks: its name says so to assistive technology, and a drawn sign after
 * its text shows everyone who sees it. The sign is hidden from assistive technology, so that the name stays exact, and drawn in the
 * link's own colour, so that it has the contrast of the link's text, which axe checks, in both themes.
 */
async function openNotices(
  page: Page,
  name: string,
  href: string,
  follow: (link: Locator) => Promise<void> = (link) => link.click(),
): Promise<Page> {
  const problems = await collectProblems(page);
  await page.goto("/");
  await waitForDocument(page);
  await page.evaluate(() => Object.defineProperty(window, "stillTheSamePage", { value: true }));
  const link = page.getByRole("banner").getByRole("link", { name: `${name} (opens in a new tab)`, exact: true });
  await expect(link).toHaveAccessibleName(`${name} (opens in a new tab)`);
  await expect(link).toHaveAttribute("href", href);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  const sign = link.locator("svg");
  await expect(sign).toBeVisible();
  await expect(sign).toHaveAttribute("aria-hidden", "true");
  await expect(link.getByRole("img")).toHaveCount(0);
  const linkColour = await link.evaluate((element) => getComputedStyle(element).color);
  expect(await sign.evaluate((element) => getComputedStyle(element).stroke)).toBe(linkColour);

  const opened = page.context().waitForEvent("page");
  await follow(link);
  const notices = await opened;
  await notices.waitForLoadState();
  expect(await notices.evaluate(() => window.opener)).toBeNull();
  expect(new URL(page.url()).pathname).toBe("/");
  expect(await page.evaluate(() => "stillTheSamePage" in window)).toBe(true);
  await expect(page.locator(".document-view")).toHaveAttribute("data-engine-state", "ready");
  expect(await problems()).toEqual([]);
  return notices;
}

test("the Licenses link opens the third-party licence notices in a new tab", async ({ page }) => {
  const notices = await openNotices(page, "Licenses", "/third-party-licenses.txt");
  await expect(notices).toHaveURL(/\/third-party-licenses\.txt$/);
  await expect(notices.locator("body")).toContainText(
    "The app bundles dependencies which contain the following licenses",
  );
});

// The same from the keyboard: Tab to the link (Option+Tab in WebKit, see tabTo), then Enter.
test("the Licenses link opens the notices in a new tab from the keyboard too", async ({ page, browserName }) => {
  const notices = await openNotices(page, "Licenses", "/third-party-licenses.txt", async (link) => {
    await tabTo(page, browserName, link);
    await expect(link).toBeFocused();
    await page.keyboard.press("Enter");
  });
  await expect(notices).toHaveURL(/\/third-party-licenses\.txt$/);
});

// The engine's WebAssembly package contains code from Rust crates and the Rust standard library, whose licences require their notices
// to accompany every copy (WEB-002; config/engine-files.ts publishes them from the package).
test("the Engine licenses link opens the engine's licence notices in a new tab", async ({ page, request }) => {
  const notices = await openNotices(page, "Engine licenses", "/engine-licenses/THIRD-PARTY-LICENSES.txt");
  await expect(notices).toHaveURL(/\/engine-licenses\/THIRD-PARTY-LICENSES\.txt$/);
  await expect(notices.locator("body")).toContainText(
    "Third-party software in the BayanDocs engine WebAssembly package",
  );
  for (const path of [
    "RUST-STANDARD-LIBRARY-COPYRIGHT.html",
    "LICENSES/GPL-3.0-or-later.txt",
    "LICENSES/LicenseRef-BayanDocs-App-Store-Permission.txt",
  ]) {
    expect((await request.get(`/engine-licenses/${path}`)).ok(), path).toBe(true);
  }
});

test("the page is cross-origin isolated", async ({ page }) => {
  await page.goto("/");
  expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(true);
});

/**
 * Opens the app with the system colour scheme set to light or dark.
 * Playwright's colour-scheme emulation is lost when Firefox moves a cross-origin-isolated page into its own process,
 * so the scheme is applied to the loaded page and the page is then reloaded (the reload stays in that process).
 * The reload waits until the app has started: a reload while the engine's worker is still downloading its files now and
 * then makes WebKit fail the reload itself or the reloaded page's own scripts ("WebKit encountered an internal error").
 */
async function openWithSystemScheme(page: Page, colorScheme: "light" | "dark"): Promise<void> {
  await page.goto("/");
  await waitForDocument(page);
  await page.emulateMedia({ colorScheme });
  await page.reload();
  expect(await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(colorScheme === "dark");
}

for (const colorScheme of ["light", "dark"] as const) {
  test(`the theme follows the system preference (${colorScheme})`, async ({ page }) => {
    await openWithSystemScheme(page, colorScheme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
    const darkTheme = page.getByRole("switch", { name: "Dark theme" });
    if (colorScheme === "dark") {
      await expect(darkTheme).toBeChecked();
    } else {
      await expect(darkTheme).not.toBeChecked();
    }
  });
}

/**
 * Moves keyboard focus forward from wherever it is (the top of a freshly loaded page) until `target` has it, the way a keyboard
 * user would. WebKit, like Safari on macOS, skips links and form controls on plain Tab unless Full Keyboard Access is turned on,
 * so it needs Alt+Tab (Option+Tab); Chromium and Firefox use Tab.
 */
async function tabTo(page: Page, browserName: string, target: Locator, maxPresses = 5): Promise<void> {
  const key = browserName === "webkit" ? "Alt+Tab" : "Tab";
  for (let presses = 0; presses < maxPresses; presses += 1) {
    await page.keyboard.press(key);
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error(`${maxPresses} presses of ${key} never reached the target`);
}

test("the dark-theme switch works from the keyboard and is remembered", async ({ page, browserName }) => {
  await openWithSystemScheme(page, "light");
  const darkTheme = page.getByRole("switch", { name: "Dark theme" });
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const lightBackground = await background();

  await tabTo(page, browserName, darkTheme);
  await expect(darkTheme).toBeFocused();
  await page.keyboard.press("Space");
  await expect(darkTheme).toBeChecked();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await background()).not.toBe(lightBackground);

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("switch", { name: "Dark theme" })).toBeChecked();
});
