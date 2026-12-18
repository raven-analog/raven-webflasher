# RAVEN Web Flasher

One button, **Connect goggles**, does it all: it reads the model and firmware over ADB and, with ADB
off, turns ADB on first (root ADB, until the next restart; nothing is written). G3 and N3 take
different routes, and the goggles' own answers over the USB service lane say which model it is before
ADB is on, so the model is never chosen by hand. On its tested firmware each model goes on to the
build picker with its matching build already selected: a Goggles 3 on 01.00.1600, or a Goggles N3 on
01.00.0900 (its only supported firmware).

Web flasher for DJI Goggles 3 (G3 Beta) and Goggles N3 (Early Alpha): pick a RAVEN build, try it in
RAM or install it, update to a newer one. Runs in Chrome or Edge over WebUSB, nothing to install on
the PC. N3 is Early Alpha and still in bring-up: it can run a non-persistent **RAM try** or a
**permanent install** that survives reboots (with optional start-at-power-on) while SELinux stays
Enforcing. The permanent route keeps the package under `/data/raven/current` and writes its
executable/library payload as flat `/vendor/raven_*` files via the two-domain route; the stock
`upgrade_test` saved-command slot loads `/vendor/raven_boot.rc` via `ctl.loadrc` and starts an init
service that runs `/system/bin/dji_glasses` with `LD_PRELOAD=/vendor/raven_bootstrap.so`, handing
the process to the Raven boot script in `u:r:dji_services:s0`. To show
VIDEO0, the flasher installs a tiny GUI-hide helper once (flat `/vendor/n3_hide_gui.so` via the
two-domain route, and `/data/dji/raven_hidden_ui.sh`). There is no entry in DJI's menu on the N3;
the analog view comes up on its own on VIDEO0.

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

- **G3 Beta** uses `e3t_zv902`, incremental `38460`, DJI build `10.00.67.17` (01.00.1600). The
  flasher installs the `g3_1600` package: RAM trial, install, and start-at-power-on.
- **N3 Early Alpha** uses `e3t_zv300`, incremental `29024` (01.00.0900) — its only supported
  firmware. SELinux is never toggled. Two routes are offered:
  - **Try in RAM:** the `n3_0900` package is staged under `/data/raven/ram` from the root ADB shell
    and `analog_view` is launched from there; the session ends on reboot.
  - **Install (stays after a reboot):** the full package tree is staged under
    `/data/raven/current` and every `exec`/`lib` index entry is copied as a flat
    `/vendor/raven_<path with / → _>` file through the two-domain route (`su` remounts `/vendor`
    rw, `dji_services` writes over the log-export lane, `su` verifies hashes and remounts ro).
    Boot start (optional, off or on) plants the stock `upgrade_test` saved command in
    `/cache/upgrade_test`: `/system/bin/setprop ctl.loadrc /vendor/raven_boot.rc;
    /system/bin/setprop dji.raven.boot 1; : upgrade_test`. At ~9 s init loads the fixed flat rc and
    starts the `raven_boot` oneshot service, which runs `/system/bin/dji_glasses`
    (`dji_services_exec`) with `LD_PRELOAD=/vendor/raven_bootstrap.so`; the bootstrap hands the
    process to `/system/bin/sh /data/raven/boot_main.sh boot`, staying in `u:r:dji_services:s0`.
    `boot_main.sh` waits 120 s for the cold boot to settle, hides DJI's GUI (the helper above),
    clears the cached Sparrow2 hook state so the receiver reloads it from RAM, starts `analog_view`
    from the flat `/vendor` binary and retries (up to 5 times) because the first cold-boot tune can
    fail. The first start can take a few minutes. A foreign `/cache/upgrade_test` saved command is
    left untouched; arming/disarming only replaces or removes Raven's own command. Updating keeps
    the previous tree for rollback; uninstalling removes the flat `/vendor` files and the boot
    trigger. The flat payload lives in `/vendor` and is replaced by DJI firmware updates;
    `/data/raven` and `/cache/upgrade_test` survive OTAs. `/vendor` is always left read-only and
    `/system` is never touched.
  DJI's stock GUI plane covers VIDEO0; the flasher hides it with a small LD_PRELOAD helper
  (`public/n3-hide-gui.so`, source in `tools/n3-hide-gui.c`) that runs inside `dji_glasses` via the
  log-export lane. The helper is installed once as a flat `/vendor/n3_hide_gui.so` and launched by
  `/data/dji/raven_hidden_ui.sh`. The script leaves that hidden `dji_glasses` process running: it
  owns the `omc_keys` (5D joystick) uinput device the RAVEN menu reads, and because it runs outside
  init, `init.svc.dji_glasses` stays stopped. A background helper demotes its threads to
  `SCHED_OTHER`/nice 19 so its real-time UI/timer threads cannot preempt the receiver's
  `SCHED_FIFO` threads. Stopping a session kills the hidden process before restoring the stock init
  service. See [raven#24](https://github.com/raven-analog/raven/pull/24) and the N3 notes in
  `docs/N3-PORT.md`. Preview at `/flasher?mock=n3`. The flasher can turn ADB on on 01.00.0900 only
  (below).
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
formal="01.00.0900"/>`). The model is detected automatically from these answers; the page sends no
route by hand.

- **G3:** service commands to module `0x1b` (cmdset `0x07`, payload `01`). The command id is not
  fixed: it moves between builds and between boots (`0x64` on `01.00.1600`, `0x65` on another unit
  running `32055`), so the flasher sends `0x64` first and then sweeps `0x60–0x6f`, stopping when the
  goggles leave the bus. That keeps the recorded fast path to one frame and still enables a build
  that answers a different id. None of it does anything on an N3.
- **N3, firmware 01.00.0900 only:** `dji_blackbox` (module `0x5d`, answers sender `0x0a` only) runs
  its client string unquoted in a root shell (`busybox df | grep <string>`;
  [CVE-2026-133716](https://nvd.nist.gov/vuln/detail/CVE-2026-133716)). The DUML vector — sender
  `0x0a` → `0x5d`, cmd set `0x19`, cmd `0x31`, type `0x40`, payload `01 02 00 <len> <string> 00`, the
  `foo` probe marker, and the `e8`/`00` = ran, `d7` = busy, else = no handler reply codes — matches
  LAP87/OpenDJI `tools/duml/exp_blackbox_rce.py` (verified 2026-12-14). The flasher first asks
  whether the export answers, then sends `foo;setprop service.adb.root 1;setprop sys.usb.config
  none;sleep 1;setprop sys.usb.config rndis,mass_storage,bulk,acm,adb` — the standard root-adb and
  USB-gadget reconfigure that OpenDJI's staged `boot-adb.sh` performs, inlined so nothing is written
  to the goggles. (OpenDJI runs that script from the device, so its exact bytes are not byte-verified
  here; the CVE id was likewise not confirmed against OpenDJI, which names none.) A firmware document
  naming another version stops before that.
- Neither model named in the answers: nothing beyond the handshake is sent, and the page asks for a
  restart and another try.

The success signal for both is the goggles leaving the USB bus; they come back with an ADB interface a
few seconds later. The N3 route and the lane's model detection follow OpenDJI's transcripts and the G3
1600 update capture, and still need a run on both models; the page keeps the step log under the
button for that.

## Windows: "Unable to claim interface"

Turning on ADB goes over the goggles' DUML service interface (**Interface 4**, USB ID `2CA3 0020 04`).
Chrome and Edge on Windows can only open it with the **WinUSB** driver; DJI Assistant (its
`device_bulk.inf`) and earlier Zadig use put **libusb-win32** on it, and connecting then fails with
`claimInterface ... Unable to claim interface`. Fix once with [Zadig](https://zadig.akeo.ie/):
Options → List All Devices → *BULK Interface (Interface 4)* → WinUSB → Replace Driver, then replug.
The flasher says this in its error on Windows, and the landing page FAQ explains it. Only needed when
ADB is still off (once ADB is on, the flasher uses the ADB interface).

## Removing RAVEN

Open the flasher, connect, **Remove RAVEN** (saved channels are kept), then restart the goggles
once: that also returns the radio fully to stock. On the N3 this disarms Raven's
`/cache/upgrade_test` trigger (leaving any foreign/Tinkerglass/DJI saved command untouched), then
removes `/vendor/raven_*` (including `raven_boot.rc` and `raven_bootstrap.so`), the `/data/raven`
tree/scripts and the legacy boot hooks; if the disarm cannot be verified, the uninstall stops
before deleting any files so no stale trigger remains. A failed N3 update rolls back the previous
tree/flat payload and re-arms boot start only if the previous version had it on. On the G3 Remove
runs `tgd uninstall`. For one flight without RAVEN: exit to digital in the RAVEN menu/Raven view,
or on the G3 hold BACK while powering on.

**Don't upgrade or downgrade the DJI firmware** while RAVEN is on the goggles: RAVEN works on G3
01.00.1600 and N3 01.00.0900 only. After a firmware change the runtime skips its boot start (the
goggles start stock); remove RAVEN first if the firmware must change.

## Detection (`src/lib/install-mode.ts`)

One shell round trip after connecting:

- **firmware:** `ro.dji.build.version`; RAVEN's receiver is built for G3 01.00.1600 and N3 01.00.0900;
- **tinkerglass** (`/vendor/tinkerglass/current/bin/tgd`, installed or as a RAM try): blocked, not
  supported yet (planned). RAVEN never installs next to another mod platform (one boot hook, one
  UI);
- **natartos:** blocked while it runs; its files alone are inactive and left alone;
- **any other mod:** blocked when the running stock UI preloads a library that isn't RAVEN's, a
  program runs from writable storage (`/data`, `/cache`, `/tmp`, …), or DJI's saved boot command
  slot holds a command that isn't RAVEN's (the runtime itself never overwrites such a command);
- **RAVEN** (G3: `/vendor/raven/current/bin/tgd status`; N3: `/data/raven/current/index` plus the
  boot-hook marker and view status): version, RAM try, permanent install, start at power-on.

## Install (`src/lib/goggles.ts`, `src/lib/package.ts`)

The package is `index` + `files/<path>` (read and checked file by file in the browser), uploaded to
`/data/raven/stage`; the uploaded `tgd commit` writes it to `/vendor/raven` (or a RAM tmpfs) with an
atomic swap; the session starts in the stock UI's domain; after tgd's health check (35 s) the
previous version goes (`finalize`), or comes back (`rollback`); then start at power-on is armed or
not. Remove is `tgd uninstall` (saved channels are kept). The flow follows tinkerglass'
`host/core/src/install.ts` (AGPL-3.0-or-later).

On the N3 the permanent route stages into `/data/raven/current.new`, writes the flat
`/vendor/raven_*` payload plus the fixed `/vendor/raven_boot.rc` and
`/vendor/raven_bootstrap.so`, swaps the tree into `/data/raven/current` after verification, starts
`boot_main.sh` via the service lane, and waits until `analog.status` reports `mode=analog`,
`usb=1`, `tune_error=0` and `view.status` reports `state=presenting` (up to 6 minutes for the hook
load/retry). Boot start is armed only after that health check; a failed update restores the
previous tree and flat payload. The boot mechanism follows the same flat Enforcing pattern as
Tinkerglass's N3 port (`ctl.loadrc` rc + `LD_PRELOAD` bootstrap running in the stock
`dji_glasses` domain).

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
