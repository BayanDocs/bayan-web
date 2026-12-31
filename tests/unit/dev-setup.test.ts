// scripts/dev-setup.sh downloads the browser builds that Playwright names in the background, all at once, and stops when one has no
// pinned SHA-256 or when a download fails or does not match its pin (bayan-web#2, item 1). These tests run the whole script with
// /bin/bash, as CI does (bash 3.2 on macOS), with stand-ins first on PATH for curl, which fails, sends the wrong bytes, takes its time
// or sends the script a signal as each test asks, and for pnpm, which answers Playwright's dry run with a plan that the test writes. The
// stand-in pnpm sits where the script keeps the verified binary, with the sha512 that pnpm-lock.yaml records for this machine, so the
// script takes it as installed; Node.js is the one that runs the tests, the version that the gate requires. The tests show that the
// script then prints only the error that says why it stopped, and nothing when a signal stopped it: a browser without a pin is refused
// before any download starts, and a download that still runs when the script stops is stopped with it, without a message from bash about
// that ("Terminated"), rather than failing afterwards on the folder that the script removed, with a second error that names a file that
// was fine. Every test that downloads also checks the options that keep a download secure, because the stand-in curl refuses any others.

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

/** The pnpm that the script installs on this machine: its version, and the URL and the sha512 of its binary, from pnpm-lock.yaml. */
const pnpm = pnpmBinaryPin(JSON.parse(read("package.json")).packageManager, read("pnpm-lock.yaml"), hostTarget());

/**
 * The options that the script must give curl for every download, besides those for retries: HTTPS only, after a redirect too, with TLS
 * 1.2 or later, and an error when the server answers with one, instead of its error page as the file. The stand-in curl refuses a call
 * that lacks one of them or has any other, such as --insecure.
 */
const curlOptions = ["--proto", "=https", "--proto-redir", "=https", "--tlsv1.2", "-fsSL"];

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

interface Download {
  url: string;
  /**
   * What the stand-in curl does with the URL: fail, or send bytes that are not the browser, once the other download has started; or take
   * ten seconds.
   */
  does: "fail" | "send wrong bytes" | "take its time";
  /** A signal that it sends the script first, also once the other download has started: INT, as Ctrl-C does, or TERM. */
  signal?: "INT" | "TERM";
}

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  /** The signal that ended the script, if one did. */
  signal: NodeJS.Signals | null;
  /** What the script printed on standard error, one line per item, after every process that it started has ended. */
  errors: string[];
  /**
   * The stand-in curl's log: "start <url>" when a download starts, "finished <url>" or "failed <url>" when it ends; and the "gone" of
   * `killUntilGone`.
   */
  downloads: string[];
  /** The commands that `logCommands` logged. */
  commands: string[];
  /** The browser folders the script installed. */
  installed: string[];
  /** What is left in the folder where the script makes its temporary folder. */
  leftInTemp: string[];
}

// What the script's bash can run before the script, for tests of moments that otherwise come only now and then. TEST_LOG is the stand-in
// curl's log.

/**
 * `kill` comes back only when the processes that it stopped are gone, and then logs "gone". It uses only what is built into bash, because
 * after any other command bash 3.2 would already have reported the stopped process.
 */
const killUntilGone = `kill() {
  builtin kill "$@" || return
  local pid
  for pid in "$@"; do while builtin kill -0 "$pid" 2>/dev/null; do :; done; done
  echo gone >>"$TEST_LOG"
}
`;

/** `read` first sends the script SIGTERM if two downloads run, so that the signal arrives while the script reads a list. */
const stopWhileReading = `read() {
  case "$(jobs -pr)" in *$'\\n'*) kill -TERM "$$" ;; esac
  builtin read "$@"
}
`;

/** Logs every command before it runs, as "<n> <its first line>", where n is 0 in the script's own shell and more in a subshell. */
const logCommands = `log_command() { printf '%s %s\\n' "$BASH_SUBSHELL" "\${1%%$'\\n'*}" >>"$TEST_LOG.commands"; }
trap 'log_command "$BASH_COMMAND"' DEBUG
set -o functrace
`;

/** `sha256sum` takes any file for the first browser's archive, so that the script goes on to install that browser. */
const acceptAnyFile = `sha256sum() { echo "${pins.get(firstUrl)}  $1"; }
`;

/**
 * Runs the script with a plan that names `browsers` (each a URL), and a stand-in curl that does what `downloads` says. pnpm is installed
 * already, unless `downloads` names its URL. The script's bash first runs `startUp`, if given.
 */
function runScript(browsers: string[], downloads: Download[] = [], startUp?: string): Run {
  const dir = mkdtempSync(join(tmpdir(), "dev-setup-"));
  folders.push(dir);
  const bin = join(dir, "bin");
  const tools = join(dir, "tools");
  const home = join(dir, "home");
  const temp = join(dir, "temp");
  const installs = join(dir, "browsers");
  const log = join(dir, "curl.log");
  for (const folder of [bin, home, temp, installs]) mkdirSync(folder);

  const pnpmDir = join(tools, `pnpm-${pnpm.version}`);
  mkdirSync(pnpmDir, { recursive: true });
  if (!downloads.some((download) => download.url === pnpm.url)) {
    writeFileSync(join(pnpmDir, ".lockfile-integrity"), `${pnpm.integrity}\n`);
  }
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
      "options=",
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    -o) out="$2"; shift 2 ;;',
      "    --retry | --retry-delay) shift 2 ;;",
      '    https://*) url="$1"; shift ;;',
      '    *) options="$options [$1]"; shift ;;',
      "  esac",
      "done",
      `if [ "$options" != ${shellQuote(curlOptions.map((option) => ` [${option}]`).join(""))} ]; then`,
      '  echo "stand-in curl: refused the options$options" >&2',
      "  exit 2",
      "fi",
      `log=${shellQuote(log)}`,
      'echo "start $url" >>"$log"',
      "# Waits, for at most ten seconds, until the download of $1 has started too.",
      "started() {",
      "  i=0",
      '  while ! grep -qxF "start $1" "$log" && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done',
      "}",
      'case "$url" in',
      ...downloads.map(({ url, does, signal }) => {
        // The script itself is the parent process: its own shell starts every curl.
        const first = signal === undefined ? [] : [`started ${shellQuote(other(url))}`, `kill -${signal} "$PPID"`];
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
        return `  ${shellQuote(url)})\n    ${[...first, ...action].join("\n    ")}\n    ;;`;
      }),
      '  *) echo "stand-in curl: no download planned for $url" >&2; exit 1 ;;',
      "esac",
      "",
    ].join("\n"),
  );
  for (const program of [join(pnpmDir, "pnpm"), join(bin, "curl")]) chmodSync(program, 0o755);
  const startUpFile = join(dir, "start-up.sh");
  if (startUp !== undefined) writeFileSync(startUpFile, startUp);

  const result = spawnSync("/bin/bash", [script], {
    // Only what the script needs: no GITHUB_PATH, so that it changes nothing for a CI job's later steps.
    env: {
      PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
      HOME: home,
      TMPDIR: temp,
      BAYANDOCS_TOOLS_DIR: tools,
      ...(startUp === undefined ? {} : { BASH_ENV: startUpFile, TEST_LOG: log }),
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  const lines = (text: string) => text.split("\n").filter((line) => line !== "");
  const logged = (file: string) => (existsSync(file) ? lines(readFileSync(file, "utf8")) : []);
  return {
    status: result.status,
    signal: result.signal,
    errors: lines(result.stderr),
    downloads: logged(log),
    commands: logged(`${log}.commands`),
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

  // In this order, bash 3.2 once printed "Terminated" for the stopped download in CI on macOS (WEB-DEVSETUP-TERMINATED). In the test
  // above, the script mostly waits for the download before it has ended, so that test failed only now and then.
  it("prints nothing about a stopped download that has ended before the script waits for it", slow, () => {
    const run = runScript(
      [firstUrl, secondUrl],
      [
        { url: firstUrl, does: "fail" },
        { url: secondUrl, does: "take its time" },
      ],
      killUntilGone,
    );

    expect(run.errors).toEqual([
      "curl: (22) The requested URL returned error: 404",
      `[dev-setup] error: could not download ${firstUrl}`,
    ]);
    expect(run.downloads).toContain("gone");
  });

  // A signal that ends the script makes it stop the command in the foreground too. bash 5 reports that one, unlike a stopped background
  // command, so this test guards the script's silence on Linux as well.
  it("prints nothing about a download in the foreground that it stops when a signal ends it", slow, () => {
    const run = runScript([], [{ url: pnpm.url, does: "take its time", signal: "TERM" }]);

    expect(run.signal).toBe("SIGTERM");
    expect(run.errors).toEqual([]);
    expect(run.downloads).toEqual([`start ${pnpm.url}`]);
    expect(run.leftInTemp).toEqual([]);
  });

  // The script reads its lists with `IFS='|' read`, and cleanup sees that IFS too when the signal arrives during it. It once took the
  // process IDs of both downloads for a single word then, and stopped neither.
  it("stops the downloads also when a signal ends it while it reads its list of them", slow, () => {
    const run = runScript(
      [firstUrl, secondUrl],
      [
        { url: firstUrl, does: "take its time" },
        { url: secondUrl, does: "take its time" },
      ],
      stopWhileReading,
    );

    expect(run.signal).toBe("SIGTERM");
    expect(run.errors).toEqual([]);
    expect(run.downloads.filter((line) => !line.startsWith("start "))).toEqual([]);
    expect(run.installed).toEqual([]);
    expect(run.leftInTemp).toEqual([]);
  });

  // In a terminal, Ctrl-C sends SIGINT to the downloads as well, but bash starts a background command with SIGINT ignored, so only the
  // script can stop them.
  it("stops the downloads and ends at once, without a word, at Ctrl-C", slow, () => {
    const run = runScript(
      [firstUrl, secondUrl],
      [
        { url: firstUrl, does: "take its time", signal: "INT" },
        { url: secondUrl, does: "take its time" },
      ],
    );

    expect(run.signal).toBe("SIGINT");
    expect(run.errors).toEqual([]);
    // Both downloads had started, and both were stopped before they ended.
    expect(run.downloads.sort()).toEqual([`start ${firstUrl}`, `start ${secondUrl}`].sort());
    expect(run.installed).toEqual([]);
    expect(run.leftInTemp).toEqual([]);
  });

  // bash forgets a Ctrl-C that the command in the foreground survives, such as one that arrives when the command is about to end, unless
  // the script traps it. The script would then carry on here, and refuse the bytes that it got.
  it("ends at Ctrl-C also when the download in the foreground survives it", slow, () => {
    const run = runScript([], [{ url: pnpm.url, does: "send wrong bytes", signal: "INT" }]);

    expect(run.signal).toBe("SIGINT");
    expect(run.errors).toEqual([]);
    expect(run.downloads).toEqual([`start ${pnpm.url}`, `finished ${pnpm.url}`]);
    expect(run.leftInTemp).toEqual([]);
  });

  // Three things went wrong when a Ctrl-C met a command substitution: bash forgets one that arrives as the substitution ends, even with
  // the script's trap; bash 3.2 crashes at one that arrives during a substitution right after `wait`; and the command around an
  // interrupted substitution still runs, as `mkdir` did, with an empty path. No test can hit those moments every time, so this one shows
  // that they do not exist: from the start of the first download to the unpacking of its archive, the script uses a command substitution
  // only to check the archive.
  it("runs no command substitution while it downloads and installs a browser, except to check it", slow, () => {
    const { commands } = runScript(
      [firstUrl, secondUrl],
      [
        { url: firstUrl, does: "send wrong bytes" },
        { url: secondUrl, does: "take its time" },
      ],
      acceptAnyFile + logCommands,
    );
    const first = (text: string) => commands.findIndex((command) => command.includes(text));
    const withoutCheck = [
      ...commands.slice(first(": downloading"), first("0 check_sha256 ")),
      ...commands.slice(first('0 [ "$actual" '), first("0 unzip ")),
    ];

    expect(withoutCheck.filter((command) => /^0 (curl|wait|mkdir) /.test(command))).toHaveLength(4);
    expect(withoutCheck.filter((command) => !command.startsWith("0 "))).toEqual([]);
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

  it("refuses a pnpm that does not match the sha512 in pnpm-lock.yaml", slow, () => {
    const run = runScript([], [{ url: pnpm.url, does: "send wrong bytes" }]);

    expect(run.status).toBe(1);
    expect(run.errors).toEqual([
      expect.stringContaining(`checksum mismatch: expected ${pnpm.integrity}, got sha512-`),
      "[dev-setup] error: the pnpm download does not match the sha512 in pnpm-lock.yaml; refusing to use it",
    ]);
    expect(run.downloads).toEqual([`start ${pnpm.url}`, `finished ${pnpm.url}`]);
    expect(run.leftInTemp).toEqual([]);
  });
});
