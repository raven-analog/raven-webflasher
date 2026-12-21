// The goggles, as the pages see them: real (WebUSB ADB) or the mock (?mock in the URL).
//
// Two install routes, by model:
//  - G3: RAVEN installs standalone — its own small runtime (raven-analog/raven standalone/, derived
//    from tinkerglass) in /vendor/raven. The install follows tinkerglass' host/core/src/install.ts
//    (AGPL-3.0-or-later, Copyright Zuim and contributors), cut down to one mod: upload an extracted
//    version to /data/raven/stage, `tgd commit` from the upload, start the session in the stock UI's
//    domain, wait for tgd's health check, then finalize (or roll back) and arm boot start.
//  - N3: SELinux stays Enforcing (no permissive toggle). Two routes:
//      * RAM trial: stage the receiver bins on /data/raven/ram under the root ADB shell and launch
//        analog_view, which loads the Sparrow2 hook, starts rk_analogd and draws VIDEO0 itself (the
//        build's `ram` descriptor).
//      * permanent install: full package under /data/raven/current, exec/lib payload as flat
//        /vendor/raven_* files written through the two-domain route (su remounts /vendor,
//        dji_services writes), and the stock upgrade_test saved command → ctl.loadrc
//        /vendor/raven_boot.rc → init service + LD_PRELOAD bootstrap for boot start. Device
//        scripts live in n3-scripts.ts; see installN3Persistent.
//    DJI's GUI plane is hidden by a small LD_PRELOAD helper (n3-hide-gui.so), installed once as a
//    flat /vendor file and launched via the log-export lane; the hidden UI process is kept alive
//    because it owns the omc_keys (5D joystick) uinput device. See n3HideStockGui().
import { compatible, identify, IDENTITY_QUERY, models, type Identity, type Route } from "./models.ts";
import type { Bundle, RamDescriptor } from "./builds.ts";
import { GogglesAdb, adbDevice, pickGoggles, type AdbOpts } from "./adb.ts";
import { enableAdb as enableAdbOverUsb, runN3ServiceCommand } from "./usb-enable.ts";
import { remountVendor } from "./vendor.ts";
import { OTHERS, PROBE, RAVEN, RAVEN_N3, parseProbe, classify, type InstallMode, type TgdStatus } from "./install-mode.ts";
import { sendStage } from "./stage.ts";
import { readPackage, type Package, type PkgFile } from "./package.ts";
import { isRootContext, observeSelinux, readSelinux, selinuxDetails, selinuxSummary, type SelinuxCheck } from "./selinux.ts";
import {
  N3_PERM, n3ArmCacheScript, n3BootMainScript, n3BootRc, n3BootScript, n3CacheBootScript,
  n3DisarmBootScript, n3FlatPath, n3HiddenUiDemoteScript, n3HiddenUiScript, n3InstallFlatScript,
  n3RestoreUiScript, n3RunViewScript, n3StartScript, n3StopScript,
} from "./n3-scripts.ts";
export { n3HiddenUiScript, n3HiddenUiDemoteScript };

export type Step = "check" | "prepare" | "upload" | "commit" | "start" | "health" | "finish";

export interface GogState extends Identity {
  permissive: boolean;      // observed/prepared while reading state (G3). N3 preparation is delayed
                            // until a mutating operation, so merely connecting stays read-only.
  ready: boolean;           // the install may proceed (G3: permissive; N3: root ADB + service lane)
  readyReason?: string;     // when !ready, why, for the UI; undefined when ready
  selinux?: SelinuxCheck;   // latest readback, including failed queries
  mode: InstallMode;        // standalone, or blocked by another mod platform
  other: string | null;     // the other platform found, for the status rows
  raven: string | null;     // RAVEN's version when installed (or in RAM)
  dir: string | null;
  ram: boolean;
  bootStart: boolean;       // armed: RAVEN starts at every normal power-on
  bootStartPossible: boolean;
  running: boolean;         // a RAVEN session runs now
  lastBoot: string | null;
  lastCrash: string | null;
}

export interface RunOpts {
  target: "ram" | "vendor";
  bootStart: boolean;
  log: (s: string) => void;
  step: (s: Step) => void;
  progress: (done: number, total: number) => void;
  uiDrawing?: (drawing: boolean) => void;
}

export interface RunResult { ok: boolean; rolledBack: boolean; error?: string; dir?: string }

export interface Goggles {
  readonly mock: boolean;
  /** Read the model and firmware over ADB, then disconnect. With ADB off, the user picks the
   *  goggles and ADB is turned on first (`route`); nothing else is sent or written. */
  inspect(route: Route, log?: (s: string) => void): Promise<GogState>;
  /** Connect over ADB; when ADB is off, turn it on over the service interface first. */
  connect(log?: (s: string) => void, route?: Route): Promise<void>;
  state(): Promise<GogState>;
  run(bundle: Bundle, o: RunOpts): Promise<RunResult>;
  uninstall(purge: boolean, log: (s: string) => void): Promise<void>;
  /** Delete the files an inactive tinkerglass left on /vendor (`mode.cleanup`). Its settings stay. */
  removeTinkerglass(): Promise<void>;
  setBootStart(on: boolean): Promise<void>;
  leaveRam(): Promise<void>;
  close(): Promise<void>;
}

function detectionOnly(id: Identity): GogState {
  const reason = id.model === "Unknown"
    ? "We couldn't confirm the model. Check the USB connection and try again."
    : !id.firmwareOk ? `This build does not match the tested ${id.model} firmware (${models[id.model].firmware}).`
    : `${id.model} firmware confirmed. This read-only check has ended.`;
  return {
    ...id, mode: { route: "blocked", reason }, permissive: false, ready: false, readyReason: reason, other: null,
    raven: null, dir: null, ram: false, bootStart: false, bootStartPossible: false,
    running: false, lastBoot: null, lastCrash: null,
  };
}

/** SELinux state shared by the standalone runtime and host: physical addresses of the kernel's
 *  enforce word, written only when the word reads one of these signatures. A wrong address is
 *  skipped, never written. Both addresses are tried on supported G3 and N3 firmware. */
const SELINUX = { addrs: ["0x17b6648", "0x17e6888"], sigs: ["0x01000100", "0x01000000"], enforceOffset: 1 };
const SELINUX_PERMISSIVE_WORD = "0x01000000";

/** tinkerglass' contract: health_check_s 35, plus the stock UI's settle time and margin. */
const HEALTH_TIMEOUT_MS = 90_000;
const START_GRACE_MS = 5000;
// The N3 RAM daemon has to load the Sparrow2 hook on-device and bring the stream up before the
// receiver reports usb=1 / demod=quadversity; don't give up before this.
const N3_START_GRACE_MS = 30_000;
// The N3 cold-boot Sparrow2 hook load and a retry after a failed first tune can take a few minutes.
const N3_PERM_HEALTH_TIMEOUT_MS = 360_000;
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const healthy = (s: TgdStatus | null) => !!s?.session?.running && /healthy=1/.test(s.session.info ?? "");

function notHealthy(before: TgdStatus | null, after: TgdStatus | null): string {
  const lastCrash = after?.last_crash;
  const crash = lastCrash && lastCrash !== before?.last_crash
    ? ` (${before ? "" : "last recorded crash, timing unverified: "}${lastCrash})` : "";
  return `RAVEN did not become healthy${crash}`;
}

function parseJson(out: string): Record<string, unknown> | null {
  const line = out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

export class RealGoggles implements Goggles {
  readonly mock = false;
  private dev?: GogglesAdb;
  private lastSelinux?: SelinuxCheck;
  private adbOpts: AdbOpts;
  enable: typeof enableAdbOverUsb = enableAdbOverUsb;   // the ADB enable (tests replace it)
  private pkgs = new Map<string, Package>();
  constructor(adbOpts: AdbOpts = {}) { this.adbOpts = adbOpts; }

  // A separate short-lived connection: read the identity and disconnect. Never fall back to
  // installation; with ADB off, only the enable itself goes over the service lane.
  async inspect(route: Route, log: (s: string) => void = () => {}): Promise<GogState> {
    const dev = await this.link(true, route, log);
    try {
      const response = await dev.sh(IDENTITY_QUERY);
      return detectionOnly(identify(response.code === 0 ? response.out : ""));
    } finally {
      await dev.close();
    }
  }

  /** An ADB connection. With `pick`, the user chooses the goggles: one with ADB off has it turned
   *  on first. Without, a goggles this site may already open is used, or ADB is turned on. */
  private async link(pick: boolean, route: Route, log: (s: string) => void): Promise<GogglesAdb> {
    let device: USBDevice | undefined;
    if (pick) {
      device = await pickGoggles(this.adbOpts);
      if (!device) throw new Error("No goggles selected.");
      const d = adbDevice(device, this.adbOpts);
      if (d) { log("ADB was already on; the enable route was skipped."); return GogglesAdb.on(d, this.adbOpts); }
    } else {
      // goggles with ADB this site may already use: no picker
      try { const d = await GogglesAdb.allowed(this.adbOpts); if (d) { log("ADB was already on; the enable route was skipped."); return d; } } catch { /* none yet */ }
    }
    // the picker lists the goggles with ADB on or off; with ADB off, turn it on first
    log("ADB is off: turning it on…");
    device ??= await pickGoggles(this.adbOpts);
    if (!device) throw new Error("No goggles selected.");
    const on = await this.enable(log, { device, route, usb: this.adbOpts.usb });
    // the goggles come back with ADB after a few seconds; an allowed device needs no click
    for (let i = 0; on === "enabled" && i < 19; i++) {
      await wait(1000);
      try { const d = await GogglesAdb.allowed(this.adbOpts); if (d) { log("ADB is on"); return d; } } catch { /* not back yet */ }
    }
    const d = await GogglesAdb.allowed(this.adbOpts);
    if (d) { log("ADB is on"); return d; }
    throw new Error("ADB should be on now: click the button again.");
  }

  async connect(log: (s: string) => void = () => {}, route: Route = "G3") {
    await this.dev?.close();
    this.lastSelinux = undefined;
    this.dev = await this.link(false, route, log);
  }

  private need(): GogglesAdb {
    if (!this.dev) throw new Error("not connected");
    return this.dev;
  }

  /** A tgd command; its one JSON line. `bin` defaults to the installed tgd. */
  private async tgd(args: string, bin: string = RAVEN.tgd): Promise<Record<string, unknown>> {
    const r = await this.need().sh(`${bin} ${args} 2>&1`);
    const j = parseJson(r.out);
    if (!j) throw new Error(`tgd ${args.split(" ")[0]}: no answer (${r.out.trim().slice(-200) || `exit ${r.code}`})`);
    if (j.ok !== true) throw new Error(`tgd ${args.split(" ")[0]}: ${String(j.error ?? "failed")}`);
    return j;
  }

  private async status(): Promise<TgdStatus | null> {
    const r = await this.need().sh(`[ -x ${RAVEN.tgd} ] && ${RAVEN.tgd} status 2>&1`);
    return parseJson(r.out) as TgdStatus | null;
  }

  private async selinuxMode(): Promise<SelinuxCheck["mode"]> {
    const { identity, context } = this.lastSelinux ?? {};
    this.lastSelinux = { ...await readSelinux((cmd) => this.need().sh(cmd)),
      ...(identity ? { identity } : {}), ...(context ? { context } : {}) };
    return this.lastSelinux.mode;
  }

  /** Make SELinux permissive until the next reboot through the signature-guarded /dev/mem route
   *  shared with tgd boot. The 32-bit word is read back after the byte write: getenforce alone is
   *  not a valid verifier on the N3 because u:r:su:s0 may be denied that query. */
  private async makePermissive(): Promise<boolean> {
    if ((await this.selinuxMode()) === "Permissive") return true;
    const dev = this.need();
    for (const a of SELINUX.addrs) {
      const v = (await dev.sh(`busybox devmem ${a} 32 2>&1`)).out.trim().toLowerCase();
      if (!SELINUX.sigs.includes(v)) continue;
      if (v === SELINUX_PERMISSIVE_WORD) return true;
      const target = "0x" + (parseInt(a, 16) + SELINUX.enforceOffset).toString(16);
      await dev.sh(`busybox devmem ${target} 8 0x00`);
      for (let i = 0; i < 10; i++) {
        const word = (await dev.sh(`busybox devmem ${a} 32 2>&1`)).out.trim().toLowerCase();
        if (word === SELINUX_PERMISSIVE_WORD || (await this.selinuxMode()) === "Permissive") return true;
        await wait(300);
      }
    }
    return false;
  }

  // ---- N3 RAM-daemon runtime -------------------------------------------------------------------
  // The N3 is never installed into /vendor: its Enforcing policy forbids the write, the staged tgd
  // is not executable there, and there is no runtime permissive toggle (setenforce denied, every
  // /dev/mem access EPERM). So RAVEN runs the proven bench path over ADB instead — stage the
  // receiver bins on /data under the root ADB shell (u:r:su:s0) and launch analog_view, which loads
  // the Sparrow2 hook on-device, starts rk_analogd and draws VIDEO0 itself. No /vendor write, no
  // SELinux toggle, nothing to brick; a power cycle returns the goggles to stock.

  /** The RAM descriptor for a run (the build's own), or the stable defaults for `state` detection. */
  private ramPaths(bundle?: Bundle): RamDescriptor {
    return bundle?.build.ram ?? {
      root: RAVEN_N3.root, data_root: RAVEN_N3.dataRoot, run_root: RAVEN_N3.run, ipc: RAVEN_N3.ipc,
      push: [], entry: RAVEN_N3.entry, daemon: RAVEN_N3.daemon, fonts: RAVEN_N3.fonts, args: [],
    };
  }

  /** Is our RAM-trial viewer running now? */
  private async n3Alive(): Promise<boolean> {
    return (await this.need().sh(`pidof ${RAVEN_N3.process} >/dev/null 2>&1 && echo up`)).out.includes("up");
  }

  /** The receiver's analog.status as key=value pairs (empty when there is no status file). */
  private async n3StatusKV(ipc: string): Promise<Record<string, string>> {
    const r = await this.need().sh(`cat ${ipc}/analog.status 2>/dev/null`);
    const kv: Record<string, string> = {};
    for (const line of r.out.split("\n")) { const i = line.indexOf("="); if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
    return kv;
  }

  /** Stop a running RAM trial: ask analog_view to restore stock digital (best effort), then make
   *  sure both processes are gone. Never throws. */
  private async n3Stop(ram: RamDescriptor, log: (s: string) => void = () => {}): Promise<void> {
    const entry = `${ram.root}/${ram.entry}`;
    await this.need().sh(
      `[ -x ${shq(entry)} ] && TG_UI_FONTS=${shq(`${ram.root}/${ram.fonts}`)} ${shq(entry)} stop >/dev/null 2>&1; ` +
      `pkill -x ${RAVEN_N3.process} 2>/dev/null; pkill -x rk_analogd 2>/dev/null; true`).catch(() => {});
    for (let i = 0; i < 10 && (await this.n3Alive()); i++) await wait(300);
    // The trial hides the stock UI and keeps that process running outside init so the 5D
    // joystick device stays available. Stop the hidden instance before bringing the stock init
    // service back; two dji_glasses processes would fight over the GUI plane.
    await this.need().sh(
      `if [ "$(getprop init.svc.dji_glasses)" != running ] && pidof dji_glasses >/dev/null 2>&1; then ` +
      `pkill -9 -x dji_glasses 2>/dev/null; sleep 0.3; fi; ` +
      `[ "$(getprop init.svc.dji_glasses)" = running ] || ` +
      `{ setprop dji.glasses_service 1; setprop ctl.start dji_glasses; }`).catch(() => {});
    log("stopped the running RAM trial");
  }

  /** Wait for the viewer to come up: its process stays alive and the receiver reports the Sparrow2
   *  link with the CP Fusion hook loaded (usb=1, demod=quadversity). A rejected hook
   *  (demod=unavailable) fails. Without a VTX there is no picture yet, which is not a failure. */
  private async n3WaitUp(ram: RamDescriptor, log: (s: string) => void): Promise<boolean> {
    const t0 = Date.now();
    let told = false, lastDemod = "";
    while (Date.now() - t0 < N3_START_GRACE_MS) {
      await wait(1000);
      if (!(await this.n3Alive())) return false;   // exited during start: the log says why
      const vs = (await this.need().sh(`cat ${shq(`${ram.run_root}/twotoz_analog/view.status`)} 2>/dev/null`)).out;
      if (/^state=error/m.test(vs)) {
        const msg = vs.match(/^msg=(.*)$/m)?.[1] ?? "error";
        log(`analog_view: ${msg}`);
        return false;
      }
      const kv = await this.n3StatusKV(ram.ipc);
      if (!Object.keys(kv).length) continue;
      if (!told) { told = true; log(`receiver: demod=${kv.demod ?? "?"} usb=${kv.usb ?? "?"} cfg=${kv.cfg ?? "?"} stream=${kv.stream ?? "?"}`); }
      if (kv.demod && kv.demod !== lastDemod) lastDemod = kv.demod;
      if (kv.demod === "unavailable") { log("the CP Fusion hook was rejected (demod=unavailable)"); return false; }
      // the receiver is usable once the tune has actually succeeded (mode=analog, tune_error=0)
      if (kv.usb === "1" && kv.demod === "quadversity" && kv.mode === "analog" && kv.tune_error === "0") {
        log(`receiver up: freq=${kv.freq_mhz ?? "?"} MHz signal_db=${kv.signal_db ?? "?"} link=${kv.link ?? "?"} st_video0=${kv.st_video0 ?? "0"} fps`);
        return true;
      }
    }
    // still running at the grace deadline but the Sparrow link never confirmed: fail, so the error
    // is visible instead of reporting a trial that never tuned.
    log(`analog_view did not tune in time (demod=${lastDemod || "?"})`);
    return false;
  }

  // ---- N3 permanent install: flat /vendor payload + /data/raven tree + boot scripts ------------
  // The device scripts and paths live in n3-scripts.ts. Everything that must write /vendor or
  // run/kill processes in u:r:dji_services:s0 goes over the N3 service lane (usb-enable.ts);
  // file staging and status reads use the root ADB shell.

  /** Run one command in u:r:dji_services:s0 over the N3 log-export service lane. */
  private async n3Service(command: string, opts: { allowNoAnswer?: boolean } = {}) {
    const usb = this.need().usb;
    if (!usb) throw new Error("the N3 two-domain route needs the connected USB device");
    const r = await runN3ServiceCommand(usb, command);
    if (r.error && !(opts.allowNoAnswer && /did not answer/i.test(r.error))) throw new Error(`service lane: ${r.error}`);
    return r;
  }

  /** "<sha256>:<size>" of a device file, or "" when missing (same check as the hide helper). */
  private async n3FileHash(path: string): Promise<string> {
    const out = (await this.need().sh(`(sha256sum ${shq(path)} 2>/dev/null || true); wc -c < ${shq(path)} 2>/dev/null || true`)).out.trim().split(/\s+/);
    if (out.length >= 3 && out[0].length === 64) return `${out[0]}:${out[out.length - 1]}`;
    return out[out.length - 1] || "";
  }

  /** The installed persistent version, read from /data/raven/current/index. */
  private async n3PermInfo(): Promise<{ installed: boolean; version?: string; id?: string; dir?: string }> {
    const r = await this.need().sh(`if [ -f ${shq(N3_PERM.index)} ]; then echo perm; sed -n '2,3p' ${shq(N3_PERM.index)}; fi`);
    const lines = r.out.replaceAll("\r", "").split("\n").map((l) => l.trim());
    if (!lines.includes("perm")) return { installed: false };
    const version = lines.find((l) => l.startsWith("version "))?.slice(8).trim() || undefined;
    const id = lines.find((l) => l.startsWith("id "))?.slice(3).trim() || undefined;
    return { installed: true, version, id, dir: version && id ? `v${version}-${id}` : undefined };
  }

  private async n3BootArmed(): Promise<boolean> {
    return (await this.need().sh(`[ -f ${shq(N3_PERM.bootHook)} ] && echo armed`)).out.includes("armed");
  }

  private async n3ReadText(path: string): Promise<string> {
    return (await this.need().sh(`cat ${shq(path)} 2>/dev/null`)).out;
  }

  private async n3WaitFile(path: string, timeoutMs: number): Promise<string> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const out = (await this.need().sh(`if [ -f ${shq(path)} ]; then echo __yes; cat ${shq(path)} 2>/dev/null; fi`)).out;
      if (out.includes("__yes")) {
        const body = out.slice(out.indexOf("__yes") + 5).trim();
        return body || "present";
      }
      await wait(250);
    }
    return "";
  }

  /** Remount /vendor read-write from su:s0, run fn (dji_services writes over the service lane),
   *  and always remount read-only afterwards. */
  private async n3VendorRw<T>(log: (s: string) => void, fn: () => Promise<T>): Promise<T> {
    const rw = await remountVendor((cmd) => this.need().sh(cmd), "rw");
    if (!rw.ok) throw new Error(`could not remount /vendor read-write (observed ${rw.observed})`);
    try {
      return await fn();
    } finally {
      const ro = await remountVendor((cmd) => this.need().sh(cmd), "ro");
      if (!ro.ok) log(`warning: /vendor is not read-only now (observed ${ro.observed})`);
    }
  }

  /** Install/verify the flat GUI-hide helper in /vendor and push the hidden-UI scripts. */
  private async n3EnsureHideHelper(log: (s: string) => void): Promise<void> {
    const dev = this.need();
    const res = await fetch("/n3-hide-gui.so");
    if (!res.ok) throw new Error(`could not load n3-hide-gui.so (HTTP ${res.status})`);
    const data = new Uint8Array(await res.arrayBuffer());
    let want = String(data.length);
    if (globalThis.crypto?.subtle) {
      const d = await crypto.subtle.digest("SHA-256", data);
      want = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("") + ":" + data.length;
    }
    if (!want || want.endsWith(":0")) throw new Error("the N3 GUI hide helper is empty");
    const have = await this.n3FileHash(N3_PERM.hideSo);
    if (have !== want) {
      log("installing the N3 GUI hide helper (small flat file in /vendor, two-domain)…");
      await dev.push("/data/dji/.raven_n3_hide_gui_stage", data, 0o644);
      await this.n3VendorRw(log, async () => {
        await this.n3Service(`cp /data/dji/.raven_n3_hide_gui_stage ${N3_PERM.hideSo} && sync && chmod 755 ${N3_PERM.hideSo} && sync`);
        if ((await this.n3FileHash(N3_PERM.hideSo)) !== want) throw new Error("the GUI hide helper did not verify in /vendor (hash/size mismatch)");
        await dev.sh("rm -f /data/dji/.raven_n3_hide_gui_stage");
      });
      log("GUI hide helper installed");
    }
    await dev.sh("mkdir -p /data/dji");
    await dev.push(N3_PERM.hiddenScript, new TextEncoder().encode(n3HiddenUiScript()), 0o755);
    await dev.push(N3_PERM.hiddenDemote, new TextEncoder().encode(n3HiddenUiDemoteScript()), 0o755);
    await dev.sh(`chmod 755 ${shq(N3_PERM.hiddenScript)} ${shq(N3_PERM.hiddenDemote)}`);
  }

  /** Install/verify the fixed flat boot rc and LD_PRELOAD bootstrap in /vendor. The rc is loaded
   *  by init via ctl.loadrc; the bootstrap hands /system/bin/dji_glasses over to boot_main.sh in
   *  dji_services. */
  private async n3EnsureBootAssets(log: (s: string) => void): Promise<void> {
    const dev = this.need();
    const res = await fetch("/raven-bootstrap.so");
    if (!res.ok) throw new Error(`could not load raven-bootstrap.so (HTTP ${res.status})`);
    const so = new Uint8Array(await res.arrayBuffer());
    const rc = new TextEncoder().encode(n3BootRc());
    const hash = async (data: Uint8Array) => {
      let h = String(data.length);
      if (globalThis.crypto?.subtle) {
        const d = await crypto.subtle.digest("SHA-256", data as BufferSource);
        h = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("") + ":" + data.length;
      }
      return h;
    };
    const soWant = await hash(so), rcWant = await hash(rc);
    if (!soWant || soWant.endsWith(":0")) throw new Error("the N3 boot bootstrap is empty");
    const needSo = (await this.n3FileHash(N3_PERM.bootstrapSo)) !== soWant;
    const needRc = (await this.n3FileHash(N3_PERM.bootRc)) !== rcWant;
    if (!needSo && !needRc) return;
    log("installing the N3 boot rc and bootstrap (flat /vendor files, two-domain)…");
    if (needSo) await dev.push("/data/dji/.raven_bootstrap_stage", so, 0o644);
    if (needRc) await dev.push("/data/dji/.raven_boot_rc_stage", rc, 0o644);
    await this.n3VendorRw(log, async () => {
      if (needSo) {
        await this.n3Service(`cp /data/dji/.raven_bootstrap_stage ${N3_PERM.bootstrapSo}.tmp && sync && chmod 644 ${N3_PERM.bootstrapSo}.tmp && mv ${N3_PERM.bootstrapSo}.tmp ${N3_PERM.bootstrapSo} && sync`);
        if ((await this.n3FileHash(N3_PERM.bootstrapSo)) !== soWant) throw new Error("the N3 boot bootstrap did not verify in /vendor (hash/size mismatch)");
        await dev.sh("rm -f /data/dji/.raven_bootstrap_stage");
      }
      if (needRc) {
        await this.n3Service(`cp /data/dji/.raven_boot_rc_stage ${N3_PERM.bootRc}.tmp && sync && chmod 644 ${N3_PERM.bootRc}.tmp && mv ${N3_PERM.bootRc}.tmp ${N3_PERM.bootRc} && sync`);
        if ((await this.n3FileHash(N3_PERM.bootRc)) !== rcWant) throw new Error("the N3 boot rc did not verify in /vendor (hash/size mismatch)");
        await dev.sh("rm -f /data/dji/.raven_boot_rc_stage");
      }
    });
    log("boot rc and bootstrap installed");
  }

  /** Launch the hidden stock UI now and wait until it hid the GUI plane. */
  private async n3ShowHiddenUi(log: (s: string) => void): Promise<void> {
    const dev = this.need();
    log("hiding DJI's GUI plane…");
    await dev.sh(`rm -rf ${shq(N3_PERM.hiddenLock)}; rm -f ${shq(N3_PERM.hideLog)}`);
    let laneError: unknown;
    try { await this.n3Service(`setsid sh ${N3_PERM.hiddenScript} >/dev/null 2>&1 &`, { allowNoAnswer: true }); }
    catch (e) { laneError = e; }
    let hidden = false, done = false, out = "";
    for (let i = 0; i < 400; i++) {
      await wait(250);
      out = await this.n3ReadText(N3_PERM.hideLog);
      if (/^hide plane/m.test(out)) hidden = true;
      if (/^done\s*$/m.test(out)) { done = true; break; }
    }
    if (!hidden) {
      if (laneError) log(`service lane: ${laneError instanceof Error ? laneError.message : laneError}`);
      throw new Error(`the stock GUI was not hidden (${out.trim().slice(-120) || "no hide log"})`);
    }
    if (!done) log("warning: the GUI hide launcher did not report done in time");
    log("stock GUI hidden");
  }

  /** Push every generated device script (boot/start/stop/hide/flat-install). */
  private async n3PushScripts(): Promise<void> {
    const dev = this.need();
    await dev.sh("mkdir -p /data/dji /data/raven/log /data/raven/run /data/raven/state");
    const scripts: [string, string][] = [
      [N3_PERM.bootScript, n3BootScript()],
      [N3_PERM.bootMain, n3BootMainScript()],
      [N3_PERM.cacheBoot, n3CacheBootScript()],
      [N3_PERM.startScript, n3StartScript()],
      [N3_PERM.stopScript, n3StopScript()],
      [N3_PERM.armScript, n3ArmCacheScript()],
      [N3_PERM.disarmScript, n3DisarmBootScript()],
      [N3_PERM.runView, n3RunViewScript()],
      [N3_PERM.restoreUi, n3RestoreUiScript()],
      [N3_PERM.installFlat, n3InstallFlatScript()],
      [N3_PERM.hiddenScript, n3HiddenUiScript()],
      [N3_PERM.hiddenDemote, n3HiddenUiDemoteScript()],
    ];
    for (const [path, text] of scripts) await dev.push(path, new TextEncoder().encode(text), 0o755);
    await dev.sh(`chmod 755 ${scripts.map(([path]) => shq(path)).join(" ")}`);
  }

  /** Arm/disarm the N3 boot start. Arming plants our upgrade_test saved command (ctl.loadrc +
   *  raven_boot init service), leaving a foreign command untouched, then creates boot_hook. */
  private async n3ArmBoot(on: boolean, log: (s: string) => void = () => {}): Promise<void> {
    const dev = this.need();
    if (on) {
      const armLog = `${N3_PERM.log}/arm_cache.log`;
      await dev.sh(`rm -f ${shq(armLog)}`);
      let laneError: unknown;
      try { await this.n3Service(`sh ${N3_PERM.armScript}`, { allowNoAnswer: true }); }
      catch (e) { laneError = e; }
      const out = await this.n3WaitFile(armLog, 5000);
      if (!/armed trigger/.test(out)) {
        if (/refusing to overwrite foreign trigger/.test(out))
          throw new Error("a foreign /cache/upgrade_test boot command is pending; left it untouched, boot start not armed");
        throw laneError ?? new Error("the N3 boot trigger was not armed");
      }
      await dev.sh(`mkdir -p ${shq(N3_PERM.state)} && : > ${shq(N3_PERM.bootHook)}`);
      log("start at power-on: on");
    } else {
      const disarmLog = `${N3_PERM.log}/disarm.log`;
      await dev.sh(`rm -f ${shq(disarmLog)}`);
      let laneError: unknown;
      try { await this.n3Service(`sh ${N3_PERM.disarmScript}`, { allowNoAnswer: true }); }
      catch (e) { laneError = e; }
      const out = await this.n3WaitFile(disarmLog, 5000);
      if (!/disarmed/.test(out)) throw laneError ?? new Error("the N3 boot trigger was not disarmed");
      await dev.sh(`rm -f ${shq(N3_PERM.bootHook)} ${shq(N3_PERM.bootDone)}`);
      log("start at power-on: off");
    }
  }

  /** Stop a running persistent session and restore the stock UI/digital receiver. */
  private async n3PermStop(log: (s: string) => void = () => {}): Promise<void> {
    const dev = this.need();
    if (!(await dev.sh(`[ -f ${shq(N3_PERM.stopScript)} ] && echo yes`)).out.includes("yes")) return;
    const donePath = `${N3_PERM.log}/stop.done`;
    await dev.sh(`rm -f ${shq(donePath)}`);
    let laneError: unknown;
    try { await this.n3Service(`setsid sh ${N3_PERM.stopScript} </dev/null >/dev/null 2>&1 &`, { allowNoAnswer: true }); }
    catch (e) { laneError = e; }
    const done = await this.n3WaitFile(donePath, 60_000);
    if (!done) throw laneError ?? new Error("the N3 session did not stop in time");
    log("stopped the running RAVEN session");
  }

  /** Run the device-side flat /vendor copy script from srcRoot, optionally verify each file. */
  private async n3RunInstallFlat(srcRoot: string, expect: PkgFile[] | null): Promise<void> {
    const dev = this.need();
    const donePath = `${N3_PERM.log}/install_flat.done`;
    await dev.sh(`rm -f ${shq(donePath)}`);
    let laneError: unknown;
    try {
      await this.n3Service(`setsid sh ${N3_PERM.installFlat} ${shq(srcRoot)} </dev/null >/dev/null 2>&1 &`, { allowNoAnswer: true });
    } catch (e) { laneError = e; }
    const done = await this.n3WaitFile(donePath, 120_000);
    const text = await this.n3ReadText(`${N3_PERM.log}/install_flat.log`);
    if (!done) throw laneError ?? new Error(`writing flat vendor files timed out${text ? `: ${text.trim().slice(-200)}` : ""}`);
    if (done !== "0") throw new Error(`writing flat vendor files failed: ${text.trim().slice(-240)}`);
    if (expect) {
      for (const f of expect) {
        const flat = n3FlatPath(f.path);
        const have = await this.n3FileHash(flat);
        if (have !== `${f.sha256}:${f.size}`) throw new Error(`flat vendor file did not verify: ${flat}`);
      }
    }
  }

  /** Roll back to the previous version tree + flat /vendor files. */
  private async n3RestorePrev(prevArmed: boolean, log: (s: string) => void): Promise<void> {
    const dev = this.need();
    await this.n3PermStop(log).catch(() => {});
    const failed = `${N3_PERM.root}.failed`;
    await dev.sh(`rm -rf ${shq(failed)}; [ -d ${shq(N3_PERM.root)} ] && mv ${shq(N3_PERM.root)} ${shq(failed)}; mv ${shq(N3_PERM.rootPrev)} ${shq(N3_PERM.root)}; sync`);
    if (!(await this.n3PermInfo()).installed) throw new Error("the previous version is missing");
    await this.n3VendorRw(log, async () => { await this.n3RunInstallFlat(N3_PERM.root, null); });
    await dev.sh(`rm -rf ${shq(failed)}`);
    if (prevArmed) {
      try { await this.n3ArmBoot(true, log); }
      catch (e) { log(`previous boot start could not be re-armed: ${e instanceof Error ? e.message : e}`); }
    }
  }

  /** Wait until the persistent viewer is presenting with the receiver locked on analog. */
  private async n3WaitPermUp(log: (s: string) => void): Promise<boolean> {
    const dev = this.need();
    const t0 = Date.now();
    let told = false, lastView = "", lastBoot = "";
    while (Date.now() - t0 < N3_PERM_HEALTH_TIMEOUT_MS) {
      await wait(1000);
      const vs = await this.n3ReadText(N3_PERM.viewStatus);
      const bs = (await this.n3ReadText(N3_PERM.bootStatus)).trim();
      const kv = await this.n3StatusKV(N3_PERM.ipc);
      const state = vs.match(/^state=(.*)$/m)?.[1]?.trim() ?? "";
      const msg = vs.match(/^msg=(.*)$/m)?.[1]?.trim() ?? "";
      if (bs && bs !== lastBoot) {
        lastBoot = bs;
        if (/^state=failed/m.test(bs)) { log(`boot: ${bs}`); return false; }
      }
      if (state === "error" && msg && msg !== lastView) { lastView = msg; log(`analog_view: ${msg}`); }
      if (!told && Object.keys(kv).length) {
        told = true;
        log(`receiver: demod=${kv.demod ?? "?"} usb=${kv.usb ?? "?"} cfg=${kv.cfg ?? "?"} stream=${kv.stream ?? "?"}`);
      }
      if (kv.demod === "unavailable") { log("the CP Fusion hook was rejected (demod=unavailable)"); return false; }
      if (kv.usb === "1" && kv.demod === "quadversity" && kv.mode === "analog" && kv.tune_error === "0" &&
          /^(presenting|viewing)$/.test(state)) {
        log(`receiver up: freq=${kv.freq_mhz ?? "?"} MHz signal_db=${kv.signal_db ?? "?"} link=${kv.link ?? "?"} st_video0=${kv.st_video0 ?? "0"} fps`);
        return true;
      }
    }
    log("analog_view did not tune in time");
    return false;
  }

  async state(): Promise<GogState> {
    const dev = this.need();
    const response = await dev.sh(IDENTITY_QUERY);
    const id = identify(response.code === 0 ? response.out : "");
    if ((id.model !== "G3" && id.model !== "N3") || !id.firmwareOk) return detectionOnly(id);
    const { firmwareOk } = id;
    // The G3 is made permissive while its state is prepared. Connecting to an N3 stays read-only:
    // readiness is only a root ADB shell (u:r:su:s0). The N3 stays Enforcing; its permanent
    // install uses flat /vendor/raven_* files written over the service lane.
    let permissive = false, ready: boolean, readyReason: string | undefined;
    if (id.model === "N3") {
      this.lastSelinux = await observeSelinux((cmd) => dev.sh(cmd));
      const root = isRootContext(this.lastSelinux);
      ready = root;
      readyReason = root ? undefined
        : "RAVEN needs a root ADB shell on the N3 (u:r:su:s0). The connected shell is not root: open the N3's root ADB and connect again.";
    } else {
      permissive = await this.makePermissive();
      ready = permissive;
      readyReason = permissive ? undefined : selinuxSummary(this.lastSelinux);
    }
    const probe = parseProbe((await dev.sh(PROBE)).out);
    const mode = classify(probe, id.model === "G3");
    let raven: string | null, ram: boolean, running: boolean, dir: string | null;
    let bootStart = false, lastBoot: string | null = null, lastCrash: string | null = null;
    if (id.model === "N3") {
      // A RAM trial runs under the su:s0 ADB shell; a permanent install runs from flat /vendor
      // files under dji_services:s0 and is detected from /data/raven/current/index.
      const ramRunning = ready && (await this.n3Alive());
      if (ramRunning) {
        running = true; ram = true; dir = RAVEN_N3.root;
        raven = (await dev.sh(`cat ${RAVEN_N3.version} 2>/dev/null`)).out.trim() || "?";
      } else {
        running = false; ram = false; dir = null; raven = null;
        if (ready) {
          const perm = await this.n3PermInfo();
          if (perm.installed) {
            const vs = await this.n3ReadText(N3_PERM.viewStatus);
            const state = vs.match(/^state=(.*)$/m)?.[1]?.trim() ?? "";
            running = /^(presenting|viewing)$/.test(state);
            dir = perm.dir ?? null;
            raven = perm.version ?? "?";
            bootStart = await this.n3BootArmed();
          }
        }
      }
    } else {
      const s = probe.raven.status;
      const installed = !!s?.installed;
      raven = installed ? s?.mods?.find((m) => m.kind === "mod")?.version ?? s?.version ?? "?" : null;
      dir = installed ? s?.dir ?? null : null;
      ram = !!s?.ram; bootStart = !!s?.armed; running = !!s?.session?.running;
      lastBoot = s?.last_boot ?? null; lastCrash = s?.last_crash ?? null;
    }
    return {
      ...id, permissive, ready, readyReason, selinux: this.lastSelinux, mode,
      other: probe.tinkerglass.present ? `tinkerglass ${probe.tinkerglass.version ?? ""}`.trim()
        : probe.tinkerglass.partial ? "tinkerglass (incomplete uninstall)"
        : probe.tinkerglass.usbActive ? "tinkerglass USB"
        : probe.natartos.present ? "natartos" : null,
      raven,
      // Both models can start at power-on now; on the N3 this uses the upgrade_test saved
      // command, /vendor/raven_boot.rc and the LD_PRELOAD bootstrap in the permanent install.
      dir, ram, bootStart, bootStartPossible: firmwareOk,
      running, lastBoot, lastCrash,
    };
  }

  /** Ensure the install may proceed — the G3 permissive, or the N3's root ADB shell — and
   *  return the assessed state. Reads the goggles afresh. */
  private async requireReady(): Promise<GogState> {
    const st = await this.state();
    if (!st.ready) {
      const detail = st.selinux ? `\n${selinuxDetails(st.selinux)}` : "";
      throw new Error(`${st.readyReason ?? selinuxSummary(st.selinux)}${detail}`);
    }
    return st;
  }

  private async package(bundle: Bundle): Promise<Package> {
    let pkg = this.pkgs.get(bundle.build.id);
    if (!pkg) { pkg = await readPackage(bundle.zip); this.pkgs.set(bundle.build.id, pkg); }
    return pkg;
  }

  private async upload(pkg: Package, o: RunOpts, update: boolean) {
    const dev = this.need();
    const dirs = new Set<string>([`${RAVEN.stage}/files`]);
    for (const f of pkg.files) dirs.add(`${RAVEN.stage}/files/${f.path}`.replace(/\/[^/]+$/, ""));
    // the only directories host code creates (the ADB shell has umask 000): tgd normalises the
    // rest of the tree at commit and removes the stage afterwards
    const m = RAVEN.treeMode;
    const r = await dev.sh(`umask 022; { [ -d ${RAVEN.data} ] || mkdir -m ${m} ${RAVEN.data}; } && rm -rf ${RAVEN.stage} && ` +
      `mkdir -m ${m} ${RAVEN.stage} && mkdir -p ${[...dirs].map(shq).join(" ")} && ` +
      `{ busybox --list 2>/dev/null | grep -x gunzip || true; }`);
    if (r.code !== 0) throw new Error(`cannot prepare ${RAVEN.stage}: ${r.out.trim().slice(-200)}`);
    const t0 = performance.now();
    const { total, original } = await sendStage(dev, pkg, /^gunzip\r?$/m.test(r.out), update, o.progress);
    const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
    o.log(`staged ${original} bytes in ${elapsed} s (${total} bytes over ADB)`);
  }

  /** Start the session as at boot: tgd in the stock UI's domain (`su` may runcon into it only
   *  while permissive). init knows our service only after a boot trigger made it parse the rc. */
  private async startSession() {
    await this.tgd("start --detach", `runcon ${RAVEN.sessionDomain} ${RAVEN.tgd}`);
  }

  private async waitHealthy({ log, uiDrawing }: RunOpts): Promise<TgdStatus | null> {
    const t0 = Date.now();
    let last: TgdStatus | null = null, seen = false, told = false, drawing = false;
    while (Date.now() - t0 < HEALTH_TIMEOUT_MS) {
      await wait(1000);
      try { last = await this.status(); } catch (e) { log(`waiting: ${e instanceof Error ? e.message : e}`); continue; }
      if (healthy(last)) return last;
      if (last?.session?.running) {
        seen = true;
        const ui = last.session.info?.match(/\bui=([1-9]\d*)\b/)?.[1];
        if (!told && ui) {
          told = true;
          log("the modded UI is up; tgd checks its health 35 s after it started…");
        }
        // An early loader report is useful feedback, never a pass for finalize or boot.
        const report = last.session.health?.match(/^pid=(\d+) loaded=(\d+) expected=(\d+) frames=([1-9]\d*)\b/);
        const ready = !!report && report[1] === ui && report[2] === report[3];
        if (ready !== drawing) {
          drawing = ready;
          uiDrawing?.(ready);
          if (ready) log("RAVEN UI is drawing frames. Keep USB connected until the health check finishes.");
        }
      } else if (seen || Date.now() - t0 >= START_GRACE_MS) return last;
    }
    return last;
  }

  async run(bundle: Bundle, o: RunOpts): Promise<RunResult> {
    o.step("check");
    const st = await this.requireReady();
    if (st.mode.route === "blocked") throw new Error(st.mode.reason);
    if (!compatible(st, bundle.build)) throw new Error("This build does not match the connected goggles and firmware.");
    return st.model === "N3" ? this.installN3(bundle, o) : this.installG3(bundle, o);
  }

  // The N3 runs the package as a non-persistent RAM-daemon trial: the receiver bins and fonts are
  // staged on /data under the root ADB shell and analog_view is launched from there. It loads the
  // Sparrow2 hook on-device, starts rk_analogd next to it and draws VIDEO0 itself. Nothing is
  // written to /vendor and SELinux is never toggled; the target is always RAM here.
  private async installN3(bundle: Bundle, o: RunOpts): Promise<RunResult> {
    return o.target === "ram" ? this.installN3Ram(bundle, o) : this.installN3Persistent(bundle, o);
  }

  private async installN3Ram(bundle: Bundle, o: RunOpts): Promise<RunResult> {
    const { log } = o;
    const dev = this.need();
    const ram = bundle.build.ram;
    if (!ram) throw new Error(
      "This build has no N3 RAM-daemon descriptor. Rebuild RAVEN from the n3_0900 profile (raven-analog/raven).");
    if (ram.root.replace(/\/+$/, "") === N3_PERM.root)
      throw new Error("This build's N3 RAM descriptor points at the persistent install tree. Rebuild it from the current n3_0900 profile.");

    o.step("prepare");
    const pkg = await this.package(bundle);
    log(`package ${pkg.dir}: ${pkg.files.length} files checked`);
    const staged = pkg.files.filter((f) => ram.push.some((p) => f.path === p.replace(/\/$/, "") || f.path.startsWith(p)));
    if (!staged.length) throw new Error("the package has no files to stage for the N3 RAM route");
    // End any running persistent session (it hides the stock UI in dji_services) before the
    // su:s0 RAM trial uses the same run dir and display.
    if (dev.usb && (await this.n3PermInfo()).installed) {
      await this.n3PermStop(log).catch((e) => log(`could not stop the installed session: ${e instanceof Error ? e.message : e}`));
    }
    await this.n3Stop(ram, log);   // end any earlier trial (restores stock digital first)
    // The stock agent needs its receiver up before the hook load resets it: a trial started right
    // after the UI came back fails the first SET_BW (the hook is up, the RF is not). Let it settle.
    log("waiting for the stock receiver to settle…");
    await wait(20_000);
    // The receiver's run state is kept on /data and survives a trial (a power cycle does not clear
    // it). A stale l1c.cfg tells analog_view the Sparrow2 hook is still loaded, so it skips loading
    // it and rk_analogd talks to a stock receiver: the tune then fails (-3) and the viewer exits. A
    // stale gui_hidden/gui_hide keeps the stock GUI hidden behind it. Clear the state so every RAM
    // trial starts from a fresh receiver.
    const stale = [
      `${ram.ipc}/l1c.cfg`, `${ram.ipc}/analog.status`, `${ram.ipc}/analog.cmd`, `${ram.ipc}/sdr-canvas.bin`,
      `${ram.run_root}/display/gui_hidden`, `${ram.run_root}/display/gui_hide`, `${ram.run_root}/display/popup.lock`,
      `${ram.run_root}/twotoz_analog/view.lock`,
    ];
    await dev.sh(`rm -f ${stale.map(shq).join(" ")}`);
    await this.n3HideStockGui(log);

    o.step("upload");
    // The viewer and receiver write their status/lock files under run_root; on a fresh /data
    // those directories do not exist yet and analog_view exits silently without them.
    const dirs = new Set<string>([
      ram.run_root, ram.ipc, `${ram.run_root}/twotoz_analog`, `${ram.run_root}/display`,
    ]);
    for (const f of staged) dirs.add(`${ram.root}/${f.path}`.replace(/\/[^/]+$/, ""));
    const mk = await dev.sh(`umask 022; rm -rf ${shq(ram.root)} && mkdir -p ${[...dirs].map(shq).join(" ")}`);
    if (mk.code !== 0) throw new Error(`cannot prepare ${ram.root}: ${mk.out.trim().slice(-200)}`);
    log(`staging ${staged.length} files to ${ram.root}…`);
    const total = staged.reduce((n, f) => n + f.size, 0);
    let done = 0;
    for (const f of staged) { await dev.push(`${ram.root}/${f.path}`, f.data, f.mode); done += f.size; o.progress(done, total); }
    await dev.sh(`chmod 755 ${shq(`${ram.root}/${ram.entry}`)} ${shq(`${ram.root}/${ram.daemon}`)}`);
    await dev.push(`${ram.root}/version`, new TextEncoder().encode(pkg.dir), 0o644);

    o.step("start");
    log("starting analog_view (loads the Sparrow2 hook, starts rk_analogd, draws VIDEO0)…");
    const entry = `${ram.root}/${ram.entry}`, fonts = `${ram.root}/${ram.fonts}`;
    const args = (ram.args ?? []).map(shq).join(" ");
    // setsid + detach so the viewer keeps running after the one-shot ADB shell returns. Close the
    // shell's inherited descriptors in the child: otherwise the background viewer keeps the ADB
    // shell stream open and the flasher waits on the launch forever. The timeout is a safety net.
    const launchCmd =
      `cd ${shq(ram.root)} && TG_UI_FONTS=${shq(fonts)} setsid sh -c ` +
      `'exec 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&-; exec "$0" "$@"' ` +
      `${shq(entry)} ${args} </dev/null >${shq(`${ram.root}/view.log`)} 2>&1 &`;
    const verifyDelays = [200, 300, 500, 750, 1000, 1000];
    let started = false, launchError = "";
    for (let attempt = 0; attempt < 3 && !started; attempt++) {
      // Do not start a second viewer when the previous launch is already alive (or still
      // starting): an empty pidof sample can be an ADB/USB transient right after the upload.
      const existing = (await dev.sh(`pidof ${RAVEN_N3.process} 2>/dev/null || true`)).out.trim();
      if (existing) { started = true; break; }
      if (attempt) log("analog_view did not start; launching again…");
      const launch = await dev.sh(launchCmd, 8000).catch((e): { out: string; code: number } =>
        ({ out: e instanceof Error ? e.message : String(e), code: -1 }));
      if (launch.code !== 0) {
        launchError = launch.out.trim().slice(-120) || `exit ${launch.code}`;
        log(`launch failed (${launchError})${attempt < 2 ? "; trying again…" : ""}`);
        if (attempt < 2) await wait(300);
        continue;
      }
      launchError = "";
      // The detached launch can return before the viewer's process is visible; confirm from fresh
      // shells over a short window instead of relaunching on a single empty pidof.
      let queried = false, checkError = "";
      for (const ms of verifyDelays) {
        await wait(ms);
        try {
          const r = await dev.sh(`pidof ${RAVEN_N3.process} 2>/dev/null || true`);
          if (r.code === 0) {
            queried = true;
            if (r.out.trim()) { started = true; break; }
          } else checkError = r.out.trim() || `shell exit ${r.code}`;
        } catch (e) { checkError = e instanceof Error ? e.message : String(e); }
      }
      if (!started && !queried) throw new Error(`could not verify analog_view: ${checkError || "ADB shell failed"}`);
    }
    if (!started) {
      throw new Error(launchError
        ? `could not launch analog_view: ${launchError}`
        : "could not launch analog_view: it is not running");
    }

    o.step("health");
    if (await this.n3WaitUp(ram, log)) {
      o.step("finish");
      log(`${pkg.dir} is running from RAM`);
      return { ok: true, rolledBack: false, dir: ram.root };
    }
    const tail = (await dev.sh(
      `tail -n 20 ${shq(`${ram.root}/view.log`)} 2>/dev/null; tail -n 20 ${shq(`${ram.ipc}/rk_analogd.log`)} 2>/dev/null`)).out.trim();
    if (tail) log(`logs: ${tail.slice(-800)}`);
    await this.n3Stop(ram);
    return { ok: false, rolledBack: false, error: "analog_view did not come up (see the log)" };
  }

  /** N3 RAM trial: DJI's stock UI owns the GUI plane (GRAP0, plane 5) that covers VIDEO0. The last
   *  frame stays even after the UI stops, and only the UI process's own display handle may change
   *  that plane's blending. So launch the stock UI once through the dji_services lane with a small
   *  LD_PRELOAD helper (n3-hide-gui.so) that sets the GUI plane's blending alpha to 0 as soon as it
   *  pushes its first frame. Keep the hidden process running (outside init): besides proving the
   *  display handle, it owns the omc_keys uinput device for the 5D joystick, which the RAVEN menu
   *  reads. The helper and the launcher script are installed once (flat /vendor file via the
   *  two-domain route). n3Stop stops this hidden process before restoring the stock init service. */
  private async n3HideStockGui(log: (s: string) => void): Promise<void> {
    await this.n3EnsureHideHelper(log);
    await this.n3ShowHiddenUi(log);
  }

  /** Permanent N3 install: full package tree under /data/raven/current, exec/lib files flat in
   *  /vendor/raven_*, and the upgrade_test → ctl.loadrc → raven_boot bootstrap chain. SELinux
   *  stays Enforcing. */
  private async installN3Persistent(bundle: Bundle, o: RunOpts): Promise<RunResult> {
    const { log } = o;
    const dev = this.need();
    o.step("prepare");
    const pkg = await this.package(bundle);
    log(`package ${pkg.dir}: ${pkg.files.length} files checked`);
    const flatFiles = pkg.files.filter((f) => f.label === "exec" || f.label === "lib");
    if (!flatFiles.length || !pkg.files.some((f) => f.path === "mods/twotoz_analog/bin/analog_view" && f.label === "exec"))
      throw new Error("the package has no N3 flat /vendor payload (rebuild from the n3_0900 profile)");
    const prev = await this.n3PermInfo();
    const prevArmed = prev.installed ? await this.n3BootArmed() : false;
    if (prev.installed) await this.n3PermStop(log);
    await this.n3Stop(this.ramPaths(bundle), log);

    o.step("upload");
    log(`staging ${pkg.files.length} files to ${N3_PERM.rootNew}…`);
    const newRoot = N3_PERM.rootNew;
    const subdirs = new Set<string>();
    for (const f of pkg.files) subdirs.add(`${newRoot}/${f.path}`.replace(/\/[^/]+$/, ""));
    const baseDirs = [
      N3_PERM.dataRoot, N3_PERM.state, N3_PERM.log, N3_PERM.run, N3_PERM.ipc, N3_PERM.view,
      `${N3_PERM.run}/display`, `${N3_PERM.dataRoot}/config`, `${N3_PERM.dataRoot}/data`,
      `${N3_PERM.dataRoot}/data/twotoz_analog`,
    ];
    const prep = await dev.sh(
      `umask 022; mkdir -p ${baseDirs.map(shq).join(" ")}; ` +
      `chmod 771 ${shq(N3_PERM.log)} ${shq(N3_PERM.run)} ${shq(`${N3_PERM.dataRoot}/config`)} ${shq(`${N3_PERM.dataRoot}/data`)} 2>/dev/null; ` +
      `rm -rf ${shq(newRoot)}; mkdir -m 0755 ${shq(newRoot)}; mkdir -p ${[...subdirs].map(shq).join(" ")}`);
    if (prep.code !== 0) throw new Error(`cannot prepare ${newRoot}: ${prep.out.trim().slice(-200)}`);
    const total = pkg.files.reduce((n, f) => n + f.size, 0) + pkg.index.length;
    let done = 0;
    for (const f of pkg.files) {
      await dev.push(`${newRoot}/${f.path}`, f.data, f.mode);
      done += f.size;
      o.progress(done, total);
    }
    await dev.push(`${newRoot}/index`, new TextEncoder().encode(pkg.index), 0o644);
    done += pkg.index.length;
    o.progress(done, total);
    await this.n3PushScripts();
    // Clear any old/legacy Raven trigger before replacing files; a foreign trigger is preserved
    // and will make the later arm step refuse instead of overwriting it.
    await this.n3ArmBoot(false, log);
    const buildId = (await dev.sh("getprop ro.build.display.id")).out.trim();
    if (buildId) await dev.push(N3_PERM.build, new TextEncoder().encode(buildId + "\n"), 0o644);
    await dev.push(N3_PERM.version, new TextEncoder().encode(pkg.dir + "\n"), 0o644);
    await dev.sh(
      `rm -f ${[N3_PERM.disabled, N3_PERM.bootHook, N3_PERM.bootDone, N3_PERM.bootStatus, N3_PERM.viewExit,
        `${N3_PERM.log}/install_flat.done`, `${N3_PERM.log}/stop.done`].map(shq).join(" ")}; ` +
      `rm -f /blackbox/system/sys_perf/*/ktop.log.777770* /blackbox/system/sys_perf/*/ktop.log.999990*; ` +
      `rm -rf ${shq(N3_PERM.bootLock)}`);

    o.step("commit");
    log("installing (flat /vendor payload, /vendor read-only afterwards)…");
    await this.n3EnsureHideHelper(log);
    await this.n3EnsureBootAssets(log);
    await this.n3VendorRw(log, async () => {
      try {
        await this.n3RunInstallFlat(newRoot, flatFiles);
        const swap = await dev.sh(
          `rm -rf ${shq(N3_PERM.rootPrev)}; ` +
          `[ -d ${shq(N3_PERM.root)} ] && mv ${shq(N3_PERM.root)} ${shq(N3_PERM.rootPrev)}; ` +
          `mv ${shq(newRoot)} ${shq(N3_PERM.root)}; sync`);
        if (swap.code !== 0) throw new Error(`could not swap in the new version tree: ${swap.out.trim().slice(-160)}`);
      } catch (e) {
        // Restore the previous flat payload when an update failed during the vendor write/swap;
        // a fresh install removes any partially written flat files.
        if (prev.installed) {
          await dev.sh(`[ -d ${shq(N3_PERM.root)} ] || mv ${shq(N3_PERM.rootPrev)} ${shq(N3_PERM.root)}`).catch(() => {});
          try { await this.n3RunInstallFlat(N3_PERM.root, null); } catch { /* best effort */ }
        } else {
          try { await this.n3Service("rm -f /vendor/raven_*"); } catch { /* best effort */ }
        }
        await dev.sh(`rm -rf ${shq(newRoot)}`).catch(() => {});
        throw e;
      }
    });
    await dev.sh(`rm -f ${[N3_PERM.disabled, N3_PERM.bootDone, N3_PERM.bootStatus, N3_PERM.viewExit].map(shq).join(" ")}`);

    o.step("start");
    log("starting analog_view…");
    await this.n3Service(`sh ${N3_PERM.startScript}`);

    o.step("health");
    if (await this.n3WaitPermUp(log)) {
      o.step("finish");
      try { await this.n3ArmBoot(o.bootStart, log); }
      catch (e) { log(`start at power-on unchanged: ${e instanceof Error ? e.message : e}`); }
      await dev.sh(`rm -rf ${shq(N3_PERM.rootPrev)}`);
      log(`${pkg.dir} is installed and running`);
      return { ok: true, rolledBack: false, dir: pkg.dir };
    }
    const tail = (await dev.sh(
      `tail -n 30 ${shq(`${N3_PERM.log}/boot.log`)} 2>/dev/null; ` +
      `tail -n 20 ${shq(`${N3_PERM.log}/analog_view.log`)} 2>/dev/null`)).out.trim();
    if (tail) log(`logs: ${tail.slice(-1000)}`);
    await this.n3PermStop(log).catch(() => {});
    let rolledBack = false;
    if (prev.installed) {
      log(`rolling back to ${prev.dir ?? "the previous version"}…`);
      try { await this.n3RestorePrev(prevArmed, log); rolledBack = true; }
      catch (e) { log(`rollback failed: ${e instanceof Error ? e.message : e}`); }
    }
    return { ok: false, rolledBack, error: "analog_view did not come up (see the log)" };
  }

  // The G3 route: SELinux is permissive, so the whole install runs over the ADB shell.
  private async installG3(bundle: Bundle, o: RunOpts): Promise<RunResult> {
    const { log } = o;
    const ram = o.target === "ram";

    o.step("prepare");
    const pkg = await this.package(bundle);
    log(`package ${pkg.dir}: ${pkg.files.length} files checked`);
    const before = await this.status().catch(() => null);
    if (before?.session?.running) {
      log("stopping the running RAVEN session…");
      await this.tgd("stop");
    }

    o.step("upload");
    log(`uploading ${pkg.files.length} files…`);
    await this.upload(pkg, o, !!before?.installed);

    o.step("commit");
    log(ram ? "installing into RAM…" : "installing (atomic swap, /vendor read-only afterwards)…");
    const commit = await this.tgd(`commit ${RAVEN.stage}${ram ? " --ram" : ""}`, RAVEN.stageTgd);
    const previous = typeof commit.previous === "string" ? commit.previous : null;
    await this.need().sh(`${RAVEN.tgd} journal ${shq(`${ram ? "RAM install" : "install"} ${pkg.dir} by the web flasher`)} >/dev/null 2>&1`);

    o.step("start");
    log("starting RAVEN…");
    await this.startSession();

    o.step("health");
    const after = await this.waitHealthy(o);
    o.uiDrawing?.(false);

    if (healthy(after)) {
      o.step("finish");
      if (previous && !ram) { await this.tgd("finalize"); log(`removed the previous version ${previous}`); }
      if (!ram) {
        try {
          await this.tgd(o.bootStart ? "arm" : "disarm");
          log(o.bootStart ? "start at power-on: on" : "start at power-on: off");
        } catch (e) { log(`start at power-on unchanged: ${e instanceof Error ? e.message : e}`); }
      }
      log(`${pkg.dir} is running and healthy`);
      return { ok: true, rolledBack: false, dir: pkg.dir };
    }
    const error = notHealthy(before, after);
    log(error);
    let rolledBack = false;
    if (previous && !ram) {
      log(`rolling back to ${previous}…`);
      try {
        await this.tgd("stop").catch(() => {});
        await this.tgd("rollback");
        rolledBack = true;
        await this.startSession().catch(() => {});
      } catch (e) { log(`rollback failed: ${e instanceof Error ? e.message : e}`); }
    } else {
      await this.tgd("stop").catch(() => {});
    }
    return { ok: false, rolledBack, error };
  }

  async uninstall(purge: boolean, log: (s: string) => void) {
    const st = await this.requireReady();
    if (st.model === "N3") {
      const dev = this.need();
      const perm = await this.n3PermInfo();
      const ram = this.ramPaths();
      if (perm.installed) {
        await this.n3PermStop(log);
        await this.n3Stop(ram, log);
        log(purge ? "removing RAVEN and its saved channels…" : "removing RAVEN (saved channels are kept)…");
        // Remove our boot trigger (leaving a foreign one untouched) before deleting the scripts;
        // fail the uninstall if this cannot be verified so a stale trigger never blocks other mods.
        await this.n3ArmBoot(false, log);
        await this.n3VendorRw(log, async () => {
          await this.n3Service("rm -f /vendor/raven_* /vendor/n3_hide_gui.so");
          const left = (await dev.sh("ls /vendor/raven_* /vendor/n3_hide_gui.so 2>/dev/null")).out.trim();
          if (left) throw new Error(`could not remove the flat /vendor files: ${left.slice(-120)}`);
        });
        const hiddenCleanup = [
          N3_PERM.hiddenScript, N3_PERM.hiddenDemote, N3_PERM.hideLog, N3_PERM.hiddenLock,
          "/data/dji/raven_restore_ui.lock", "/data/dji/.raven_n3_hide_gui_stage",
        ];
        if (purge) {
          await dev.sh(`rm -rf ${shq(N3_PERM.dataRoot)} ${hiddenCleanup.map(shq).join(" ")}`);
        } else {
          const remove = [
            N3_PERM.root, N3_PERM.rootNew, N3_PERM.rootPrev, `${N3_PERM.root}.failed`,
            N3_PERM.state, N3_PERM.run, N3_PERM.log, RAVEN_N3.root, `${N3_PERM.dataRoot}/stage`,
            N3_PERM.bootScript, N3_PERM.bootMain, N3_PERM.cacheBoot, N3_PERM.startScript,
            N3_PERM.stopScript, N3_PERM.armScript, N3_PERM.disarmScript, N3_PERM.runView,
            N3_PERM.restoreUi, N3_PERM.installFlat, ...hiddenCleanup,
          ];
          await dev.sh(`rm -rf ${remove.map(shq).join(" ")}`);
        }
        log("removed; the stock UI is running");
        log("restart the goggles once to finish (radio fully stock)");
        return;
      }
      // RAM-daemon trial only, or a broken/partial persistent install: remove any stale Raven
      // boot trigger/scripts before deleting the /data tree so it cannot block another custom OS.
      if ((await dev.sh(`[ -f ${shq(N3_PERM.disarmScript)} ] && echo yes`)).out.includes("yes"))
        await this.n3ArmBoot(false, log);
      await this.n3Stop(ram, log);
      log(purge ? "removing the RAM runtime and saved channels…" : "removing the RAM runtime (saved channels are kept)…");
      await dev.sh(purge ? `rm -rf ${shq(ram.data_root)}` : `rm -rf ${shq(ram.root)} ${shq(ram.run_root)}`);
      log("removed; the stock UI is running");
      log("a power cycle returns the radio fully to stock");
      return;
    }
    if (!(await this.status())) { log("RAVEN is not installed"); return; }
    log(purge ? "removing RAVEN and its saved channels…" : "removing RAVEN (saved channels are kept)…");
    const r = await this.tgd(`uninstall${purge ? " --purge" : ""}`);
    log(`removed${r.ram ? " (including the RAM try)" : ""}; the stock UI is running`);
    log("restart the goggles once to finish (radio fully stock, SELinux back to normal)");
  }

  async removeTinkerglass() {
    // read afresh: tinkerglass must still be inactive right before its files go
    const st = await this.requireReady();
    if (st.mode.route !== "blocked" || st.mode.cleanup !== "tinkerglass")
      throw new Error(st.mode.route === "blocked" ? `${st.mode.reason} Nothing was removed.` : "There are no tinkerglass files to remove.");
    const sh = (cmd: string) => this.need().sh(cmd);
    const root = OTHERS.tinkerglassRoot;
    let failed = "";
    try {
      const rw = await remountVendor(sh, "rw");
      if (!rw.ok) failed = `could not make /vendor writable (${rw.out.slice(-120) || rw.observed}); nothing was removed`;
      else {
        const r = await sh(`rm -rf ${root} 2>&1; sync; if [ -e ${root} ] || [ -L ${root} ]; then echo @@LEFT; else echo @@GONE; fi`);
        if (!r.out.includes("@@GONE")) failed = `could not remove all of ${root} (${r.out.replace("@@LEFT", "").trim().slice(-160) || "no answer"})`;
      }
    } finally {
      const ro = await remountVendor(sh, "ro");
      if (!ro.ok) failed += `${failed ? "; " : ""}/vendor is not read-only now: restart the goggles`;
    }
    if (failed) throw new Error(failed);
  }

  async setBootStart(on: boolean) {
    const st = await this.requireReady();
    if (st.model === "N3") {
      const perm = await this.n3PermInfo();
      if (!perm.installed) throw new Error("RAVEN is not installed on the Goggles N3.");
      await this.n3ArmBoot(on);
      return;
    }
    await this.tgd(on ? "arm" : "disarm");
  }

  async leaveRam() {
    const dev = this.need();
    const id = identify((await dev.sh(IDENTITY_QUERY)).out);
    if (id.model === "N3") {
      const perm = await this.n3PermInfo();
      if (perm.installed && !(await this.n3Alive())) {
        // Permanent N3 session: stop analog_view and restore the stock UI.
        await this.n3PermStop();
      } else {
        // RAM trial (stock digital restored); the staged /data files are left for a quick
        // restart, and a reboot would clear the running process just the same.
        await this.n3Stop(this.ramPaths());
      }
    } else {
      await this.tgd("leave-ram");
    }
  }

  async close() { await this.dev?.close(); this.dev = undefined; }
}

class MockGoggles implements Goggles {
  readonly mock = true;
  constructor(kind: MockKind = "clean") {
    if (kind === "n3") Object.assign(this.s, { model: "N3", firmware: models.N3.firmware, bootStartPossible: true, permissive: false });
    if (kind === "installed") Object.assign(this.s, { raven: "0.2.9", dir: "v0.2.9-1a2b3c4d", bootStart: true, running: true, lastBoot: "ok" });
    if (kind === "leftover") Object.assign(this.s, { other: "tinkerglass (incomplete uninstall)", mode: { route: "blocked", cleanup: "tinkerglass", reason:
      "tinkerglass was uninstalled, but left files behind (demo). They have to go before RAVEN can be installed." } });
    if (kind === "tinkerglass") Object.assign(this.s, { other: "tinkerglass 0.3.0", mode: { route: "blocked", reason:
      "tinkerglass 0.3.0 is on these goggles (demo). tinkerglass isn't supported yet: support for adding RAVEN to tinkerglass is coming later. For now: remove tinkerglass with its own app (Uninstall), restart the goggles, then connect again." } });
  }
  private s: GogState = {
    model: "G3", firmware: models.G3.firmware, firmwareOk: true, permissive: true, ready: true, mode: { route: "standalone" }, other: null,
    raven: null, dir: null, ram: false, bootStart: false, bootStartPossible: true, running: false, lastBoot: null, lastCrash: null,
  };
  async inspect(_route: Route) {
    const { model, firmware, firmwareOk } = this.s;
    return detectionOnly({ model, firmware, firmwareOk });
  }
  async connect(_log?: (s: string) => void, _route?: Route) { await wait(400); }
  async state() { await wait(150); return structuredClone(this.s); }
  async run(bundle: Bundle, o: RunOpts): Promise<RunResult> {
    const steps: Step[] = ["check", "prepare", "upload", "commit", "start", "health", "finish"];
    for (const st of steps) {
      o.step(st); o.log(`${st}…`);
      if (st === "upload") for (let i = 0; i <= 20; i++) { o.progress(i, 20); await wait(60); }
      else await wait(st === "health" ? 1800 : 400);
    }
    const dir = `v${bundle.build.mod_version}-mock1234`;
    Object.assign(this.s, { raven: bundle.build.mod_version, dir, ram: o.target === "ram", running: true });
    if (o.target === "vendor") this.s.bootStart = o.bootStart;
    return { ok: true, rolledBack: false, dir };
  }
  async uninstall(_purge: boolean, log: (s: string) => void) {
    await wait(600); log("removed; the stock UI is running");
    Object.assign(this.s, { raven: null, dir: null, ram: false, bootStart: false, running: false });
  }
  async removeTinkerglass() { await wait(600); Object.assign(this.s, { other: null, mode: { route: "standalone" } }); }
  async setBootStart(on: boolean) { await wait(200); this.s.bootStart = on; }
  async leaveRam() { await wait(300); Object.assign(this.s, { ram: false, raven: null, dir: null, running: false }); }
  async close() {}
}

export type MockKind = "n3" | "clean" | "installed" | "tinkerglass" | "leftover";
export const makeGoggles = (mock: boolean, kind: MockKind = "clean"): Goggles =>
  (mock ? new MockGoggles(kind) : new RealGoggles());
