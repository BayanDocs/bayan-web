#!/usr/bin/env bash
# Sets up everything needed to build and test bayan-web, at pinned versions with verified checksums (ADR-0017):
#   1. Node.js (the version in .nvmrc). Uses an existing installation of exactly that version; otherwise downloads it and checks its SHA-256.
#   2. pnpm (the version in package.json "packageManager"): its native binary for this machine, checked against the sha512 that
#      pnpm-lock.yaml records for it. Corepack is not used (Node.js 25 and later no longer ship it, and it checks only pnpm's wrapper).
#   3. The project's packages, with `pnpm install --frozen-lockfile` (pnpm checks every package against pnpm-lock.yaml).
#   4. The three browser engines Playwright tests in (Chromium's headless shell, Firefox, WebKit). Playwright says which builds this
#      machine needs; each archive is checked against the SHA-256 pinned below, and an archive without a pin is refused before any
#      download starts.
#   5. On Ubuntu 24.04, the libraries those browsers need, from the signed Ubuntu archive frozen at a snapshot date. CI's Ubuntu job
#      runs in a container that has already installed them, as exact files, from deps/ubuntu-packages.lock (scripts/ubuntu-packages.sh),
#      so there this step finds them all installed and runs no apt.
# It is idempotent: each step checks whether its result is already in place and skips the work if so.
# Used by developers, by agent sessions (the cloud environment's setup script calls it) and by CI, so all three test with the same tools.
#
# Supported platforms: Ubuntu 24.04 on x86-64, and macOS 14 or later on Apple Silicon or Intel.
# Written for bash 3.2, the version macOS ships: no associative arrays, mapfile or case-changing expansions, and no arrays at all,
# so `set -u` can never trip over an empty one (bash before 4.4 treats an empty "${array[@]}" as an unbound variable).
#
# Usage: scripts/dev-setup.sh
#
# Pins change only in the monthly dependency session (docs/plan/06-agent-workflow.md), together with package.json. To update the
# browser pins: list the archives with `pnpm exec playwright install --dry-run chromium-headless-shell firefox webkit`, once on
# Linux and once with PLAYWRIGHT_HOST_PLATFORM_OVERRIDE set to each of mac14, mac14-arm64, mac15, mac15-arm64, mac26 and
# mac26-arm64; then hash every archive from its publisher (Google's storage.googleapis.com for the Chromium headless shell,
# Microsoft's playwright.download.prss.microsoft.com for Firefox and WebKit; the addresses Playwright reports on cdn.playwright.dev
# redirect to those two, while its /builds/<browser>/... paths for Firefox and WebKit serve Microsoft's CDN storage directly) and
# from npmmirror (cdn.npmmirror.com/binaries/chrome-for-testing/… and cdn.npmmirror.com/binaries/playwright/builds/…), a mirror
# run by a different organization. Pin a hash only when both agree, and record any archive that has no independent copy yet.
set -euo pipefail

NODE_VERSION=24.24.0 # LTS security release, published 2026-12-09 (high-severity fixes in HTTP/2, TLS and crypto); must equal .nvmrc
PLAYWRIGHT_VERSION=1.66.1 # must equal @playwright/test in package.json; the browser builds below belong to this version
APT_SNAPSHOT=20261223T000000Z # Ubuntu archive as of 2026-12-23 00:00 UTC: the snapshot of deps/ubuntu-packages.lock (a test keeps them equal)

# SHA-256 of each Node.js download, from nodejs.org's SHASUMS256.txt for v24.24.0, whose signature by a Node.js release key was checked.
node_sha256() {
  case "$1" in
    linux-x64) echo e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 ;;
    darwin-arm64) echo b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960 ;;
    darwin-x64) echo 9f749d88dc6e897408052afabe47634f9543b3f79a1e019324cbc8adba4c4862 ;;
    *) return 1 ;;
  esac
}

# SHA-256 and URL of every browser archive Playwright 1.66.1 may download on a supported platform (ffmpeg excluded: no test
# records video). Unless marked otherwise, each hash was read from the publisher and confirmed identical on npmmirror on 2026-12-24.
BROWSER_PINS='
# Ubuntu 24.04, x86-64
5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430  https://cdn.playwright.dev/builds/cft/161.0.8219.4/linux64/chrome-headless-shell-linux64.zip
9f77ed29d3605342ea3af5d9a39b900ca6d187ab56bd7dd2f0fcbbadc7d06324  https://cdn.playwright.dev/dbazure/download/playwright/builds/firefox/1589/firefox-ubuntu-24.04.zip
16c5b6a01d0208bb79e554f0d18d43099c98530ad0598f3b594e71e759c801ea  https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2413/webkit-ubuntu-24.04.zip
# macOS, Intel and Apple Silicon (the Chromium headless shell and Firefox are the same build on every macOS version)
92462e2436870bcefffb92ddcfc02d3f6132cd121761d48aa97819ba984b321a  https://cdn.playwright.dev/builds/cft/161.0.8219.4/mac-x64/chrome-headless-shell-mac-x64.zip
e83e1a940a6cda44cdc72a07c85da0452997723018761cf560de28cb7d3535c7  https://cdn.playwright.dev/builds/cft/161.0.8219.4/mac-arm64/chrome-headless-shell-mac-arm64.zip
07b3298c2a51fdc8a7cb3816345f19005166f577b389df193c2f806468ec036c  https://cdn.playwright.dev/dbazure/download/playwright/builds/firefox/1589/firefox-mac.zip
1d48210153238e1bee32531866cb920199d3acadc88abe8e17f3a8bdea9392e1  https://cdn.playwright.dev/dbazure/download/playwright/builds/firefox/1589/firefox-mac-arm64.zip
# WebKit on macOS 14 (revision 2251, unchanged since Playwright 1.63.0) and macOS 15 (revision 2413)
50ce5d7004274b01b106dda5ceee6703013b7bd0d0384457cd93a524ced34202  https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2251/webkit-mac-14.zip
2754eca5bab8773a6b1315528e7d8f342977ace799b3a91314e1be0cb324ee49  https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2251/webkit-mac-14-arm64.zip
2fc8ce6c7db5b61c428028486ff1976c68174913d6ab1df33e59fc7a995148b7  https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2413/webkit-mac-15.zip
2f8f07eee3a47d32d04631d8c1ee6eb45897634541bb374aedc33aff67bd770b  https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2413/webkit-mac-15-arm64.zip
# WebKit on macOS 26 and later (revision 2413). NOT INDEPENDENTLY CONFIRMED: npmmirror does not mirror WebKit for macOS 26 (on
# 2026-12-24 its lists for revisions 2388 and 2413 ended at mac-15, and it answered 404 for these two files), so these two are
# confirmed only across the two serving systems Microsoft runs: its download service and its separate CDN storage
# (cdn.playwright.dev/builds/..., which serves them directly).
# Re-check them in the monthly dependency session (owner decision, 2026-10-04), and look for another independent copy.
ab42a5d279a4c283edee710c8d0211b6315ed24739e98ce62d14fc4387fc50b5  https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2413/webkit-mac-26.zip
33342756fbc4a5252ba0d0ca3a8d98fd6ede82f4abad7bdef6b3196b3832cecf  https://cdn.playwright.dev/dbazure/download/playwright/builds/webkit/2413/webkit-mac-26-arm64.zip
'

# Ubuntu 24.04 packages the browsers need: Playwright 1.66.1's own lists (fonts and tools, Chromium, Firefox, WebKit), merged.
# Each one must also be a requested package of deps/ubuntu-packages.lock (a test checks it): add a new one there too, with the lock
# command, or CI's container would lack it and this script would fall back to apt there.
APT_PACKAGES='
  xvfb fonts-noto-color-emoji fonts-unifont libfontconfig1 libfreetype6 xfonts-cyrillic xfonts-scalable
  fonts-liberation fonts-ipafont-gothic fonts-wqy-zenhei fonts-tlwg-loma-otf fonts-freefont-ttf libasound2t64
  libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1
  libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3
  libxkbcommon0 libxrandr2 libavcodec60 libcairo-gobject2 libgdk-pixbuf-2.0-0 libgtk-3-0t64 libpangocairo-1.0-0
  libx11-xcb1 libxcb-shm0 libxcursor1 libxi6 libxrender1 gstreamer1.0-libav gstreamer1.0-plugins-bad
  gstreamer1.0-plugins-base gstreamer1.0-plugins-good libicu74 libatomic1 libenchant-2-2 libepoxy0 libevent-2.1-7t64
  libflite1 libgles2 libgstreamer-gl1.0-0 libgstreamer-plugins-bad1.0-0 libgstreamer-plugins-base1.0-0
  libgstreamer1.0-0 libgtk-4-1 libharfbuzz-icu0 libharfbuzz0b libhyphen0 libjpeg-turbo8 liblcms2-2 libmanette-0.2-0
  libopus0 libpng16-16t64 libsecret-1-0 libvpx9 libwayland-client0 libwayland-egl1 libwayland-server0 libwebp7
  libwebpdemux2 libwoff1 libxml2 libxslt1.1 libx264-164 libavif16
'

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOOLS_DIR="${BAYANDOCS_TOOLS_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/bayandocs}"
PATH_ADDED="" # directories this script put on PATH, for the hint printed at the end
TMP_ROOT="$(mktemp -d)" # downloads go here; removed however the script ends (cleanup)

# Runs however the script ends. It first stops every command that the script started and that still runs: the browser downloads that
# setup_browsers runs in the background and, when a signal ends the script, the command in the foreground too, which bash then also
# lists as a running job. A download would otherwise fail on the removed folder after the script had stopped, with a second error
# about a file that was fine. Then it waits for each command that it stopped, with bash's own messages discarded, because bash reports
# a stopped command ("Terminated") the next time it waits for one. It names their process IDs: a plain `wait` never waits for the
# command in the foreground, nor for a download that has already ended, so bash would report either one after `rm`, for everyone to
# see. A command that the script may not stop, such as apt-get under sudo, is not waited for. IFS is its own, because a signal that
# arrives during an `IFS='|' read` would otherwise make one word of all the process IDs, and no download would be stopped.
cleanup() {
  local IFS=$' \t\n' pid stopped=""
  for pid in $(jobs -pr); do
    if kill "$pid" 2>/dev/null; then stopped="$stopped $pid"; fi
  done
  if [ -n "$stopped" ]; then
    # shellcheck disable=SC2086 # one process ID per word
    wait $stopped 2>/dev/null || true
  fi
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT
# Ctrl-C ends the script, and cleanup runs. Without this trap, bash forgets a Ctrl-C that the command in the foreground survives, such as
# one that arrives when the command is about to end, and carries on with the next command. The trap removes itself and sends the script
# the signal again, which then ends it, so that whatever started the script sees that Ctrl-C did. A command around a $(…) that Ctrl-C
# interrupts still runs before the trap, with that part empty or cut short, so no command may take a path that it writes to or removes
# from a $(…) of its own.
trap 'trap - INT; kill -INT "$$"' INT

log() { printf '[dev-setup] %s\n' "$*"; }
die() {
  printf '[dev-setup] error: %s\n' "$*" >&2
  exit 1
}

# Runs a command as root: directly when we are root, otherwise through sudo (CI runners allow it without a password).
as_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n "$@"; fi
}

# Prints the SHA-256 of a file as lowercase hex. Linux has sha256sum; macOS has shasum instead.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Downloads a URL over HTTPS only, redirects included.
download() {
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 2 -o "$2" "$1" || die "could not download $1"
}

# Starts downloading a URL in the background, with download's options; the caller waits for the job ($!) and checks the file. The job
# is curl itself, a simple command started with `&`, so that cleanup can stop it.
download_in_background() {
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL --retry 3 --retry-delay 2 -o "$2" "$1" </dev/null &
}

# Checks a downloaded file against an expected SHA-256 before anything uses it, and removes it if it does not match.
check_sha256() {
  local url="$1" expected="$2" file="$3" actual
  actual="$(sha256_of "$file")"
  if [ "$actual" != "$expected" ]; then
    rm -f "$file"
    die "checksum mismatch for $url (expected $expected, got $actual); refusing to use it"
  fi
}

# Downloads a URL and checks the file against an expected SHA-256 before anything uses it.
fetch_verified() {
  download "$1" "$3"
  check_sha256 "$1" "$2" "$3"
}

# Puts a directory first on PATH for the rest of this script and, in GitHub Actions, for the job's later steps.
prepend_path() {
  export PATH="$1:$PATH"
  if [ -n "${GITHUB_PATH:-}" ]; then
    grep -qxF "$1" "$GITHUB_PATH" 2>/dev/null || echo "$1" >>"$GITHUB_PATH"
  else
    PATH_ADDED="$1:$PATH_ADDED"
  fi
}

# The build this machine needs: linux-x64 (glibc), darwin-arm64 or darwin-x64. Prints nothing on an unsupported machine.
host_target() {
  case "$(uname -s)/$(uname -m)" in
    Linux/x86_64)
      # The official Linux builds need glibc; distributions built on musl (such as Alpine) are not supported.
      if getconf GNU_LIBC_VERSION >/dev/null 2>&1; then echo linux-x64; fi
      ;;
    Darwin/*)
      # This sysctl reports Apple Silicon even to programs running under Rosetta, so an Apple Silicon Mac always gets arm64 builds.
      if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then echo darwin-arm64; else echo darwin-x64; fi
      ;;
  esac
}

is_ubuntu_2404() {
  # shellcheck disable=SC1091 # a system file, not part of this repository
  [ -r /etc/os-release ] && (. /etc/os-release && [ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = 24.04 ])
}

check_pins_match_repository() {
  [ "$(tr -d '[:space:]' <"$REPO_ROOT/.nvmrc")" = "$NODE_VERSION" ] ||
    die ".nvmrc does not match NODE_VERSION=$NODE_VERSION in this script; update both together"
  grep -q "\"@playwright/test\": \"$PLAYWRIGHT_VERSION\"" "$REPO_ROOT/package.json" ||
    die "package.json does not pin @playwright/test $PLAYWRIGHT_VERSION; update this script's browser pins together with it"
}

setup_node() {
  if [ "$(node --version 2>/dev/null || true)" = "v$NODE_VERSION" ]; then
    log "Node.js $NODE_VERSION: already installed"
    return
  fi
  # BayanDocs cloud sessions install the pinned Node.js under /opt/bayandocs; non-login shells may not have it on PATH yet.
  if [ -r /etc/profile.d/zz-bayandocs.sh ]; then
    # shellcheck disable=SC1091
    . /etc/profile.d/zz-bayandocs.sh
    if [ "$(node --version 2>/dev/null || true)" = "v$NODE_VERSION" ]; then
      log "Node.js $NODE_VERSION: found in the BayanDocs cloud environment"
      return
    fi
  fi
  local target sha dir
  target="$(host_target)"
  sha="$(node_sha256 "$target")" ||
    die "no pinned Node.js build for this machine; install Node.js $NODE_VERSION yourself (for example with nvm or fnm, which read .nvmrc), then run this script again"
  dir="$TOOLS_DIR/node-v$NODE_VERSION-$target"
  if [ "$("$dir/bin/node" --version 2>/dev/null || true)" != "v$NODE_VERSION" ]; then
    log "Node.js $NODE_VERSION: downloading and verifying the $target build"
    fetch_verified "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-$target.tar.xz" "$sha" "$TMP_ROOT/node.tar.xz"
    # Unpacked beside its place and moved there only when complete, as the browsers are: a run that stops while tar unpacks (Ctrl-C, or
    # a signal to the script, whose trap stops tar, see cleanup) leaves only the .partial folder, which the next run removes, never a
    # partial Node.js whose bin/node would pass the check above.
    rm -rf "$dir" "$dir.partial"
    mkdir -p "$dir.partial"
    tar -xJf "$TMP_ROOT/node.tar.xz" -C "$dir.partial" --no-same-owner
    mv "$dir.partial/node-v$NODE_VERSION-$target" "$dir"
    rm -rf "$dir.partial"
  fi
  prepend_path "$dir/bin"
  log "Node.js $NODE_VERSION: installed in $dir"
}

# Installs pnpm's native binary for this machine, pinned by pnpm-lock.yaml: package.json "packageManager" names the version, and the
# lockfile's first YAML document records the sha512 of the @pnpm/exe.<target> tarball that contains the binary.
setup_pnpm() {
  local target plan version url integrity dir
  target="$(host_target)"
  [ -n "$target" ] || die "no pinned pnpm build for this machine; README.md lists the supported platforms"
  cd "$REPO_ROOT"
  plan="$(node scripts/pnpm-binary.ts plan "$target")" || die "could not read pnpm's pins from package.json and pnpm-lock.yaml"
  read -r version url integrity <<EOF
$plan
EOF
  dir="$TOOLS_DIR/pnpm-$version"
  if [ ! -x "$dir/pnpm" ] || [ "$(cat "$dir/.lockfile-integrity" 2>/dev/null || true)" != "$integrity" ]; then
    log "pnpm $version: downloading the $target binary and checking it against pnpm-lock.yaml"
    download "$url" "$TMP_ROOT/pnpm.tgz"
    node scripts/pnpm-binary.ts verify "$TMP_ROOT/pnpm.tgz" "$integrity" ||
      die "the pnpm download does not match the sha512 in pnpm-lock.yaml; refusing to use it"
    mkdir -p "$TMP_ROOT/pnpm"
    tar -xzf "$TMP_ROOT/pnpm.tgz" -C "$TMP_ROOT/pnpm" package/pnpm
    rm -rf "$dir"
    mkdir -p "$dir"
    mv "$TMP_ROOT/pnpm/package/pnpm" "$dir/pnpm"
    chmod 755 "$dir/pnpm"
    printf '%s\n' "$integrity" >"$dir/.lockfile-integrity"
  fi
  prepend_path "$dir"
  hash -r
  [ "$(command -v pnpm)" = "$dir/pnpm" ] || die "pnpm resolves to $(command -v pnpm), not the verified $dir/pnpm"
  [ "$(pnpm --version)" = "$version" ] || die "the verified pnpm reports version $(pnpm --version), not $version"
  log "pnpm $version: ready in $dir (checked against pnpm-lock.yaml)"
}

install_packages() {
  cd "$REPO_ROOT"
  pnpm install --frozen-lockfile
  local installed
  installed="$(node -p 'require("./node_modules/@playwright/test/package.json").version')"
  [ "$installed" = "$PLAYWRIGHT_VERSION" ] || die "@playwright/test $installed is installed, but this script pins browsers for $PLAYWRIGHT_VERSION"
  log "project packages: installed from pnpm-lock.yaml"
}

# Prints the pinned SHA-256 for a browser archive URL; fails when the URL has no pin.
pinned_browser_sha256() {
  printf '%s\n' "$BROWSER_PINS" | awk -v url="$1" '$2 == url { print $1; found = 1 } END { exit found ? 0 : 1 }'
}

# Asks Playwright which browser builds this machine needs (it knows the macOS version, Apple Silicon and Rosetta) and prints one
# "install-location|download-url" line per browser, ffmpeg excluded. Playwright honours PLAYWRIGHT_BROWSERS_PATH when it reports the
# install location; otherwise it uses its default (~/.cache/ms-playwright on Linux, ~/Library/Caches/ms-playwright on macOS).
playwright_downloads() {
  local plan
  plan="$(cd "$REPO_ROOT" && pnpm exec playwright install --dry-run chromium-headless-shell firefox webkit)" ||
    die "could not ask Playwright which browser builds this machine needs"
  printf '%s\n' "$plan" | awk '
    /^ *Install location:/ { sub(/^ *Install location: */, ""); location = $0; next }
    /^ *Download url:/ { sub(/^ *Download url: */, ""); if (location != "") print location "|" $0; location = "" }
  ' | grep -v '/ffmpeg-[^/|]*|' || true
}

setup_browsers() {
  local downloads location url name sha needed="" pending="" count=0 pid number
  downloads="$(playwright_downloads)"
  [ -n "$downloads" ] || die "Playwright reported no browser builds to install; its dry-run output may have changed"
  # First the pin of every build to install, so that one without a pin stops the script before any download starts.
  while IFS='|' read -r location url; do
    [ -n "$location" ] || continue
    name="${location##*/}"
    if [ -f "$location/INSTALLATION_COMPLETE" ]; then
      log "browser $name: already installed in $location"
      continue
    fi
    case "$url" in https://*) ;; *) die "Playwright reported an unexpected download URL for $name: $url" ;; esac
    sha="$(pinned_browser_sha256 "$url")" ||
      die "no pinned SHA-256 for $url, so it is not downloaded. This machine is not a supported platform, or @playwright/test changed without this script's pins. On an unsupported platform, install the browsers yourself with 'pnpm exec playwright install chromium-headless-shell firefox webkit' and run this script again."
    needed="$needed$location|$url|$sha
"
  done <<EOF
$downloads
EOF
  # Then the downloads, all at once in the background; if the script stops before they end, cleanup stops them. No $(…) may run from here
  # to check_sha256 below: even with the script's trap, bash forgets a Ctrl-C that arrives as one ends, and bash 3.2 crashes at a Ctrl-C
  # that arrives during one right after `wait`.
  while IFS='|' read -r location url sha; do
    [ -n "$location" ] || continue
    count=$((count + 1))
    log "browser ${location##*/}: downloading"
    download_in_background "$url" "$TMP_ROOT/browser-$count.zip"
    pending="$pending$!|$count|$location|$url|$sha
"
  done <<EOF
$needed
EOF
  # Each one is checked against its pin as soon as it has arrived, before it is unpacked.
  while IFS='|' read -r pid number location url sha; do
    [ -n "$pid" ] || continue
    name="${location##*/}"
    wait "$pid" || die "could not download $url"
    check_sha256 "$url" "$sha" "$TMP_ROOT/browser-$number.zip"
    mkdir -p "${location%/*}/" # with the last slash, this is right for a folder directly under / too
    rm -rf "$location" "$location.partial"
    unzip -q "$TMP_ROOT/browser-$number.zip" -d "$location.partial"
    mv "$location.partial" "$location"
    # Playwright treats a browser directory as installed when this marker exists, so it never downloads an unverified copy itself.
    touch "$location/INSTALLATION_COMPLETE"
    log "browser $name: verified and installed in $location"
  done <<EOF
$pending
EOF
}

setup_browser_libraries() {
  if ! is_ubuntu_2404; then
    [ "$(uname -s)" = Darwin ] ||
      log "browser libraries: pinned for Ubuntu 24.04 only; on this system, 'pnpm exec playwright install-deps' lists what the browsers need"
    return 0
  fi
  local package missing="" count=0 total=0
  for package in $APT_PACKAGES; do
    total=$((total + 1))
    if [ "$(dpkg-query -W -f='${db:Status-Abbrev}' "$package" 2>/dev/null || true)" != "ii " ]; then
      missing="$missing $package"
      count=$((count + 1))
    fi
  done
  if [ "$count" -eq 0 ]; then
    log "browser libraries: all $total Ubuntu packages already installed"
    return
  fi
  log "browser libraries: installing $count Ubuntu packages from snapshot $APT_SNAPSHOT"
  as_root apt-get -o DPkg::Lock::Timeout=120 -o Acquire::Retries=3 update --snapshot "$APT_SNAPSHOT"
  # shellcheck disable=SC2086 # $missing is a space-separated list of package names and must split into words
  as_root env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 install -y --no-install-recommends \
    --snapshot "$APT_SNAPSHOT" $missing
  log "browser libraries: installed"
}

main() {
  [ "$#" -eq 0 ] || die "usage: scripts/dev-setup.sh (it takes no arguments)"
  check_pins_match_repository
  setup_node
  setup_pnpm
  install_packages
  setup_browsers
  setup_browser_libraries
  if [ -n "$PATH_ADDED" ]; then
    log "add the pinned tools to your PATH (for example in your shell profile): export PATH=\"$PATH_ADDED\$PATH\""
  fi
  log "done. Run 'pnpm verify' to check everything."
}

main "$@"
