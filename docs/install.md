# Installing Ergatai (Agent Guide)

This document tells an automated agent (or a human following scripted steps) how to
download and install Ergatai from the published GitHub Releases. It uses **full URLs
only** — never concatenate or template a URL. Detect the operating system and
architecture first; do not assume a specific OS or CPU.

Repository: `windreach/ergatai`
Releases page (full URL): https://github.com/windreach/ergatai/releases
Installer script (full URL): https://raw.githubusercontent.com/windreach/ergatai/main/install.sh

## Supported platforms

- Linux x86_64 — fully supported (portable bundle + `.AppImage`/`.deb`).
- Linux aarch64 — no prebuilt portable bundle yet; build from source (see README).
- macOS arm64 — supported via `.dmg` and portable bundle (manual install).
- Windows — **NOT supported.** If the host is Windows, stop immediately and tell
  the user that Ergatai does not support Windows yet (lock IPC and terminal PTY
  depend on Unix-only APIs).

## Step 0 — Detect OS and architecture

Run this first and branch on the result. Do not hard-code any OS or architecture.

```bash
OS="$(uname -s)"
ARCH="$(uname -m)"
echo "OS=$OS ARCH=$ARCH"

case "$OS" in
  MINGW*|MSYS*|CYGWIN*|Windows_NT)
    echo "Ergatai does not support Windows yet. Aborting."
    exit 1
    ;;
esac
```

## Prerequisites

- `curl`
- `unzip` (for portable bundles)
- `tar` (fallback for nats-server)
- `sha256sum` on Linux, `shasum -a 256` on macOS

## Option 1 — One-click install (Linux and macOS, auto-detect)

Run the installer script using its **full URL** (do not build or concatenate the
URL). It supports Linux (x86_64/aarch64) and macOS (Apple Silicon):

```bash
curl -sSL https://raw.githubusercontent.com/windreach/ergatai/main/install.sh | bash
```

Pin a version and/or install directory:

```bash
curl -sSL https://raw.githubusercontent.com/windreach/ergatai/main/install.sh | bash -s -- v0.1.0 /usr/local/bin
```

Defaults: version = latest release, install dir = `/usr/local/bin`.
The script resolves the latest release itself, downloads the portable bundle,
verifies/extracts it, and installs `ergatai-server` plus a pre-bundled
`nats-server`.

The script auto-detects Linux and macOS (Apple Silicon). On Intel Macs or
Windows, use Option 3 (manual download).

## Option 2 — Verify checksums (latest release)

Checksum manifest (full URL):

https://github.com/windreach/ergatai/releases/latest/download/SHA256SUMS.txt

Download it and check the asset you plan to install:

```bash
curl -fL -o /tmp/SHA256SUMS.txt https://github.com/windreach/ergatai/releases/latest/download/SHA256SUMS.txt
# Then: grep '<asset-filename>' /tmp/SHA256SUMS.txt | sha256sum -c -
```

On macOS use `shasum -a 256 -c` instead of `sha256sum -c`.

## Option 3 — Manual download from the Releases page

Open the full URL below and download the asset for your platform:

https://github.com/windreach/ergatai/releases

Assets published per release:
- Linux x86_64 portable bundle: `ergatai-portable-linux-x86_64.zip`
- macOS arm64 portable bundle: `ergatai-portable-mac-arm64.zip`
- Linux desktop installer: `Ergatai-0.1.0.AppImage`, `ergatai_0.1.0_amd64.deb`
- macOS desktop installer: `Ergatai-0.1.0-arm64.dmg`

For a fully scripted manual install on Linux x86_64, use these **full URLs** (do
not concatenate variables):

```bash
curl -fL -o /tmp/ergatai-portable-linux-x86_64.zip https://github.com/windreach/ergatai/releases/latest/download/ergatai-portable-linux-x86_64.zip
curl -fL -o /tmp/SHA256SUMS.txt https://github.com/windreach/ergatai/releases/latest/download/SHA256SUMS.txt
```

Then verify, extract, and install `bin/ergatai-server` (and `bin/nats-server`) into
your install directory (default `/usr/local/bin`).

## Run

Start the API server:

```bash
ergatai-server --port 3000 --verbose
```

The desktop app (`.AppImage`/`.deb`/`.dmg` or the unpacked `app/` inside the
portable bundle) connects to it over HTTP + SSE at `http://localhost:3000`.

## Notes for agents

- Use the **full URLs above verbatim**. Do not template, concatenate, or guess
  asset URLs.
- Detect the OS first. On Windows, stop and tell the user it is not supported.
- On macOS, do not run the Linux installer script; download manually.
- Always verify `SHA256SUMS.txt` before installing manually.
- The server spawns `nats-server` from a sibling path first, then `PATH`; ensure
  `nats-server` is on `PATH` or set `ERGATAI_NATS_BINARY`.
- If the latest release cannot be resolved, fall back to the v0.1.0 release page:
  https://github.com/windreach/ergatai/releases/tag/v0.1.0
