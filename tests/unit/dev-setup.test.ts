// scripts/dev-setup.sh downloads the browser builds that Playwright names in the background, all at once, and stops when one has no
// pinned SHA-256 or when a download fails or does not match its pin (bayan-web#2, item 1). These tests run the whole script with
// /bin/bash, as CI does (bash 3.2 on macOS), with stand-ins first on PATH for curl, which fails, sends the wrong bytes or takes its time
// as each test asks, and for pnpm, which answers Playwright's dry run with a plan that the test writes. The stand-in pnpm sits where the
// script keeps the verified binary, with the sha512 that pnpm-lock.yaml records for this machine, so the script takes it as installed;
// Node.js is the one that runs the tests, the version that the gate requires. The tests show that the script then prints only the error
// that says why it stopped: a browser without a pin is refused before any download starts, and a download that still runs when the
// script stops is stopped with it, rather than failing afterwards on the folder that the script removed, with a second error that
// names a file that was fine.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { pnpmBinaryPin } from "../../scripts/pnpm-binary.ts";

const root = join(import.meta.dirname, "../..");
const script = join(root, "scripts/dev-setup.sh");
const read = (file: string) => readFileSync(join(root, file), "utf8");

/** The browser archives that the script pins, from its BROWSER_PINS: each URL with its SHA-256. */
const pins = new Map(
  [...read("scripts/dev-setup.sh").matchAll(/^([0-9a-f]{64}) {2}(https:\/\/\S+)$/gm)].map((m) => [m[2], m[1]]),
);
const [firstUrl = "", secondUrl = ""] = [...pins.keys()];
const unpinnedUrl = "https://cdn.playwright.dev/builds/unpinned/1/unpinned-browser.zip";

/** The build of pnpm that the script installs on this machine, as its host_target chooses it. */
function hostTarget(): string {
  if (process.platform !== "darwin") return "linux-x64";
  // As the script does: this sysctl reports Apple Silicon even to programs that run under Rosetta.
  return spawnSync("sysctl", ["-n", "hw.optional.arm64"], { encoding: "utf8" }).stdout.trim() === "1"
    ? "darwin-arm64"
    : "darwin-x64";
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/**
 * What the stand-in curl does with one URL: fail, or send bytes that are not the browser, once the other download has started; or take
 * ten seconds.
 */
type Download = { url: string; does: "fail" | "send wrong bytes" | "take its time" };

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  /** What the script printed on standard error, one line per item, after every process that it started has ended. */
  errors: string[];
  /** The stand-in curl's log: "start <url>" when a download starts, "finished <url>" or "failed <url>" when it ends. */
  downloads: string[];
  /** The browser folders the script installed. */
  installed: string[];
  /** What is left in the folder where the script makes its temporary folder. */
  leftInTemp: string[];
}

/** Runs the script with a plan that names `browsers` (each a URL), and a stand-in curl that does what `downloads` says. */
function runScript(browsers: string[], downloads: Download[] = []): Run {
  const dir = mkdtempSync(join(tmpdir(), "dev-setup-"));
  folders.push(dir);
  const bin = join(dir, "bin");
  const tools = join(dir, "tools");
  const home = join(dir, "home");
  const temp = join(dir, "temp");
  const installs = join(dir, "browsers");
  const log = join(dir, "curl.log");
  for (const folder of [bin, home, temp, installs]) mkdirSync(folder);

  const lockfile = read("pnpm-lock.yaml");
  const pnpm = pnpmBinaryPin(JSON.parse(read("package.json")).packageManager, lockfile, hostTarget());
  const pnpmDir = join(tools, `pnpm-${pnpm.version}`);
  mkdirSync(pnpmDir, { recursive: true });
  writeFileSync(join(pnpmDir, ".lockfile-integrity"), `${pnpm.integrity}\n`);
  const plan = join(dir, "plan.txt");
  writeFileSync(
    plan,
    browsers
      .map((url, index) =>
        [
          `Browser ${index} (playwright browser-${index} v${index})`,
          `  Install location:    ${join(installs, `browser-${index}`)}`,
          `  Download url:        ${url}`,
          "",
        ].join("\n"),
      )
      .join("\n"),
  );
  writeFileSync(
    join(pnpmDir, "pnpm"),
    [
      "#!/bin/sh",
      "# A stand-in for pnpm (tests/unit/dev-setup.test.ts).",
      'case "$*" in',
      `  --version) echo ${pnpm.version} ;;`,
      "  'install --frozen-lockfile') ;;",
      `  'exec playwright install --dry-run chromium-headless-shell firefox webkit') cat ${shellQuote(plan)} ;;`,
      '  *) echo "stand-in pnpm: unexpected arguments: $*" >&2; exit 1 ;;',
      "esac",
      "",
    ].join("\n"),
  );
  const other = (url: string) => downloads.find((download) => download.url !== url)?.url ?? url;
  writeFileSync(
    join(bin, "curl"),
    [
      "#!/bin/sh",
      "# A stand-in for curl (tests/unit/dev-setup.test.ts): logs each download and does with it what the test asks.",
      "out=",
      "url=",
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    -o) out="$2"; shift 2 ;;',
      '    *) url="$1"; shift ;;',
      "  esac",
      "done",
      `log=${shellQuote(log)}`,
      'echo "start $url" >>"$log"',
      "# Waits, for at most ten seconds, until the download of $1 has started too.",
      "started() {",
      "  i=0",
      '  while ! grep -qxF "start $1" "$log" && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done',
      "}",
      'case "$url" in',
      ...downloads.map(({ url, does }) => {
        const action = {
          fail: [
            `started ${shellQuote(other(url))}`,
            'echo "curl: (22) The requested URL returned error: 404" >&2',
            'echo "failed $url" >>"$log"',
            "exit 22",
          ],
          "send wrong bytes": [
            `started ${shellQuote(other(url))}`,
            "printf 'not the browser' >\"$out\"",
            'echo "finished $url" >>"$log"',
          ],
          "take its time": [
            // A download that is still under way when the other one ends. Stopped, it stops its sleep and then ends by the signal,
            // as curl does.
            "sleep 10 </dev/null >/dev/null 2>&1 &",
            "sleeping=$!",
            "trap 'kill \"$sleeping\"; trap - TERM; kill -TERM $$' TERM",
            'wait "$sleeping"',
            // Like curl, which creates its output file only when the first bytes arrive, and reports only its own error.
            'if printf \'browser\' 2>/dev/null >"$out"; then echo "finished $url" >>"$log"; exit 0; fi',
            'echo "curl: (23) Failure writing output to destination" >&2',
            'echo "failed $url" >>"$log"',
            "exit 23",
          ],
        }[does];
        return `  ${shellQuote(url)})\n    ${action.join("\n    ")}\n    ;;`;
      }),
      '  *) echo "stand-in curl: no download planned for $url" >&2; exit 1 ;;',
      "esac",
      "",
    ].join("\n"),
  );
  for (const program of [join(pnpmDir, "pnpm"), join(bin, "curl")]) chmodSync(program, 0o755);

  const result = spawnSync("/bin/bash", [script], {
    // Only what the script needs: no GITHUB_PATH, so that it changes nothing for a CI job's later steps.
    env: {
      PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
      HOME: home,
      TMPDIR: temp,
      BAYANDOCS_TOOLS_DIR: tools,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  return {
    status: result.status,
    errors: result.stderr.split("\n").filter((line) => line !== ""),
    downloads: existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line !== "")
      : [],
    installed: readdirSync(installs),
    leftInTemp: readdirSync(temp),
  };
}

/** The script ends within a second; the old one, which these tests caught, ran on for the ten seconds of a download it had started. */
const slow = { timeout: 60_000 };

describe("dev-setup.sh's browser downloads", () => {
  // The script takes the Node.js that runs these tests, which PATH gives it, as installed only when it is the version of .nvmrc. With
  // any other it would download Node.js, which the stand-in curl refuses, so that every test would fail without saying why.
  beforeAll(() => {
    expect(process.version, "run the tests with the Node.js of .nvmrc, which scripts/dev-setup.sh installs").toBe(
      `v${read(".nvmrc").trim()}`,
    );
  });

  it("reads two pinned archives from the script", () => {
    expect(firstUrl).toMatch(/^https:\/\//);
    expect(secondUrl).toMatch(/^https:\/\//);
    expect(pins.has(unpinnedUrl)).toBe(false);
  });

  it("refuses a browser without a pinned SHA-256 before any download starts, and says only that", slow, () => {
    const run = runScript([firstUrl, unpinnedUrl], [{ url: firstUrl, does: "take its time" }]);

    expect(run.status).toBe(1);
    expect(run.errors).toEqual([expect.stringContaining(`[dev-setup] error: no pinned SHA-256 for ${unpinnedUrl}, `)]);
    expect(run.downloads).toEqual([]);
    expect(run.installed).toEqual([]);
    expect(run.leftInTemp).toEqual([]);
  });

  it("stops the other downloads when one fails, so that the failure is the only error", slow, () => {
    const run = runScript(
      [firstUrl, secondUrl],
      [
        { url: firstUrl, does: "fail" },
        { url: secondUrl, does: "take its time" },
      ],
    );

    expect(run.status).toBe(1);
    expect(run.errors).toEqual([
      "curl: (22) The requested URL returned error: 404",
      `[dev-setup] error: could not download ${firstUrl}`,
    ]);
    // The second download had started, and was stopped before it ended.
    expect(run.downloads.filter((line) => line.endsWith(` ${secondUrl}`))).toEqual([`start ${secondUrl}`]);
    expect(run.installed).toEqual([]);
    expect(run.leftInTemp).toEqual([]);
  });

  it("refuses a download that does not match its pin, and stops the other downloads", slow, () => {
    const run = runScript(
      [firstUrl, secondUrl],
      [
        { url: firstUrl, does: "send wrong bytes" },
        { url: secondUrl, does: "take its time" },
      ],
    );

    expect(run.status).toBe(1);
    expect(run.errors).toEqual([
      `[dev-setup] error: checksum mismatch for ${firstUrl} (expected ${pins.get(firstUrl)}, got ${sha256("not the browser")}); refusing to use it`,
    ]);
    expect(run.downloads.filter((line) => line.endsWith(` ${secondUrl}`))).toEqual([`start ${secondUrl}`]);
    expect(run.installed).toEqual([]);
    expect(run.leftInTemp).toEqual([]);
  });
});
