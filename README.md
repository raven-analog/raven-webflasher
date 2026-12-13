# RAVEN Web Flasher

**Detect goggles** reads the model and firmware over ADB, then disconnects. With ADB off it turns
ADB on first (root ADB, until the next restart; nothing is written). G3 and N3 take different routes,
and the goggles' own answers over the USB service lane say which model it is before ADB is on; pick the
model on the page when they don't. N3 Early Alpha is detection only. The separate **Connect G3 only**
flow is for G3.

Web flasher for DJI Goggles 3 (G3 Beta): pick a RAVEN build, try it in RAM, install it so it starts at every
boot, update to a newer one. Runs in Chrome or Edge over WebUSB, nothing to install on the PC.

RAVEN installs **standalone**: with its own small runtime (raven-analog/raven `standalone/`,
derived from tinkerglass), no mod loader needed. The only change in the goggles' menus is ANALOG in
Select Aircraft. The page does ADB enable (DUML), detection, install (RAM try or permanent),
start at power-on, update and uninstall.

Status: connecting and checking work on real goggles. The standalone install is host-tested (the
package is read and verified, the server lists real release entries) but **not yet verified on
real goggles**.

Close any `adb` server on the PC first (`adb kill-server`): it holds the goggles' ADB interface.

```sh
pnpm install
pnpm run build          # the page into dist/
pnpm start              # server on :8080 (PORT)
pnpm test               # server tests
pnpm run check          # type check
```

- `/` is the landing page, `/flasher` the flasher. On a phone, or in a browser without WebUSB,
  `/flasher` says it needs Chrome or Edge on a computer.
- `http://localhost:8080/flasher?mock` runs the flow with pretend goggles and builds;
  `?mock=installed` pretends RAVEN is on them already, `?mock=tinkerglass` that tinkerglass is
  (nothing can be installed).

## Supported setups

After USB connection, the flasher reads Android product name, device, incremental build and DJI
build version. It checks the firmware list of each package before selection and again before installation.

- **G3 Beta** uses `e3t_zv902`, incremental `38460`, DJI build `10.00.67.17` (01.00.1600).
- **N3 Early Alpha** uses `e3t_zv300`, incremental `29024` (01.00.0900). The flasher shows
  model and firmware only. [N3 bench testing](https://github.com/raven-analog/raven/pull/24)
  uses a separate RAM session. Preview the detection screen at `/flasher?mock=n3`.
  The flasher can turn ADB on on 01.00.0900 only (below).
- Unknown or conflicting identities stop before the install flow. The new detection logic
  has been tested with simulated properties and still needs verification on both models.

For **fully stock** DJI Goggles 3 on firmware 01.00.1600, this flasher
installs RAVEN standalone. **tinkerglass is not supported yet**; adding RAVEN to an installed
tinkerglass from this site is planned. Until then the flasher detects tinkerglass and asks to
remove it first. Other mods, mod loaders or modified firmware are not supported; the flasher detects
them and installs nothing.

If tinkerglass USB is still active after uninstall, power the goggles off and back on before reconnecting. If the flasher reports an incomplete uninstall, finish removal with the tinkerglass app first. An unused version folder alone does not block installation. See [tinkerglass issue 153](https://github.com/tinkerglass-org/tinkerglass/issues/153).

## Turning ADB on (`src/lib/duml.ts`, `src/lib/usb-enable.ts`)

With ADB off the flasher opens the goggles' USB service lane (DUML on Interface 4), sends the
handshake, and reads the model from the answers before anything else goes out: each module's version
name (`00/01`: `zv902 gl Ver.04`, `zv300 gl Ver.A`), the identity push (`00/82`) and the firmware
document the upgrade module serves in chunks (`00/4f`: `<device id="zv300"><firmware
formal="01.00.0900"/>`). **If ADB is off** on the page is *Auto-detect*; pick G3 or N3 to send that
route regardless (the log then says the goggles reported the other model).

- **G3:** one service command to module `0x1b` (cmdset `0x07`, cmd `0x64`, payload `01`). It does
  nothing on an N3.
- **N3, firmware 01.00.0900 only:** the stock log export of `dji_blackbox` (module `0x5d`, answers
  sender `0x0a` only) copies its client string unquoted into a root shell command
  ([CVE-2026-133716](https://nvd.nist.gov/vuln/detail/CVE-2026-133716); LAP87/OpenDJI
  `tools/duml/exp_blackbox_rce.py`). The flasher first asks whether the export answers and only then
  sends `foo;setprop service.adb.root 1;setprop sys.usb.config none;sleep 1;setprop sys.usb.config
  rndis,mass_storage,bulk,acm,adb`: what OpenDJI's `/data/dji/usb_adb.sh` does, without staging a
  script on the goggles. A firmware document naming another version stops before that.
- Neither model named in the answers and none picked: nothing beyond the handshake is sent.

The success signal for both is the goggles leaving the USB bus; they come back with an ADB interface a
few seconds later. The N3 route and the lane's model detection follow OpenDJI's transcripts and the G3
1600 update capture, and still need a run on both models; the page keeps the step log under the
buttons for that.

## Windows: "Unable to claim interface"

Turning on ADB goes over the goggles' DUML service interface (**Interface 4**, USB ID `2CA3 0020 04`).
Chrome and Edge on Windows can only open it with the **WinUSB** driver; DJI Assistant (its
`device_bulk.inf`) and earlier Zadig use put **libusb-win32** on it, and connecting then fails with
`claimInterface ... Unable to claim interface`. Fix once with [Zadig](https://zadig.akeo.ie/):
Options → List All Devices → *BULK Interface (Interface 4)* → WinUSB → Replace Driver, then replug.
The flasher says this in its error on Windows, and the landing page FAQ explains it. Only needed when
ADB is still off (once ADB is on, the flasher uses the ADB interface).

## Removing RAVEN

Open the flasher, connect, **Remove RAVEN** (`tgd uninstall`; saved channels are kept), then
restart the goggles once: that also returns the radio fully to stock. For one flight without
RAVEN: exit to digital in the RAVEN menu, or hold BACK while powering on.

**Don't upgrade or downgrade the DJI firmware** while RAVEN is on the goggles: RAVEN only works on
01.00.1600. After a firmware change the runtime skips its boot start (the goggles start stock);
remove RAVEN first if the firmware must change.

## Detection (`src/lib/install-mode.ts`)

One shell round trip after connecting:

- **firmware:** `ro.dji.build.version`; RAVEN's receiver is built for 01.00.1600 only;
- **tinkerglass** (`/vendor/tinkerglass/current/bin/tgd`, installed or as a RAM try): blocked, not
  supported yet (planned). RAVEN never installs next to another mod platform (one boot hook, one
  UI);
- **natartos:** blocked while it runs; its files alone are inactive and left alone;
- **any other mod:** blocked when the running stock UI preloads a library that isn't RAVEN's, a
  program runs from writable storage (`/data`, `/cache`, `/tmp`, …), or DJI's saved boot command
  slot holds a command that isn't RAVEN's (the runtime itself never overwrites such a command);
- **RAVEN** (`/vendor/raven/current/bin/tgd status`): version, RAM try, start at power-on.

## Install (`src/lib/goggles.ts`, `src/lib/package.ts`)

The package is `index` + `files/<path>` (read and checked file by file in the browser), uploaded to
`/data/raven/stage`; the uploaded `tgd commit` writes it to `/vendor/raven` (or a RAM tmpfs) with an
atomic swap; the session starts in the stock UI's domain; after tgd's health check (35 s) the
previous version goes (`finalize`), or comes back (`rollback`); then start at power-on is armed or
not. Remove is `tgd uninstall` (saved channels are kept). The flow follows tinkerglass'
`host/core/src/install.ts` (AGPL-3.0-or-later).

- `LOCAL_BUILDS=<folder>` serves `builds.json` + `raven-*-standalone.zip` from a folder instead of
  GitHub.

## Server

`server.mjs` (Node 22+, no dependencies) serves the page and:

- `GET /api/builds`: the build list, read from the GitHub Releases of `GITHUB_REPO`. Each release
  carries `raven-<...>.json` (id, channel, title, notes, date, git, mod_version, core, firmware,
  `standalone: {size, sha256}`) and `raven-<...>-standalone.zip`; raven's `release.yml` attaches
  both when a release is published. A pre-release is the test channel, a `v*` tag stable.
- `GET /api/bundle/<id>/standalone`: that build's package from our own origin (GitHub's downloads
  can't be fetched by a web page), cached and checked against its sha256. The page checks it again.
- `GET /healthz`.

No accounts, no uploads, nothing stored about visitors.

## Railway

- Build: `pnpm install && pnpm run build`
- Start: `node server.mjs`
- Variables: `GITHUB_REPO` (default `raven-analog/raven`, where the RAVEN builds are released),
  `GITHUB_TOKEN`: needed while that repository is private (a fine-grained token with read-only
  access to its Contents, which covers releases); for a public repository it only raises the
  GitHub API limit. Railway sets `PORT`.

Keep one fixed domain: the browser remembers the goggles permission per domain.

Uses ya-webadb (MIT): see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Not affiliated with DJI. DJI is a trademark of SZ DJI Technology Co., Ltd.
