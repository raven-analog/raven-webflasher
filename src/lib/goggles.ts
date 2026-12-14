// The goggles, as the pages see them: real (WebUSB ADB) or the mock (?mock in the URL).
//
// RAVEN installs standalone: its own small runtime (raven-analog/raven standalone/, derived from
// tinkerglass) in /vendor/raven. The install follows tinkerglass' host/core/src/install.ts
// (AGPL-3.0-or-later, Copyright Zuim and contributors), cut down to one mod: upload an extracted
// version to /data/raven/stage, `tgd commit` from the upload, start the session in the stock UI's
// domain, wait for tgd's health check, then finalize (or roll back) and arm boot start.
import { compatible, identify, IDENTITY_QUERY, models, type Identity, type Route } from "./models.ts";
import type { Bundle } from "./builds.ts";
import { GogglesAdb, adbDevice, pickGoggles, type AdbOpts } from "./adb.ts";
import { enableAdb as enableAdbOverUsb, runN3ServiceCommand } from "./usb-enable.ts";
import { PROBE, RAVEN, parseProbe, classify, type InstallMode, type TgdStatus } from "./install-mode.ts";
import { readPackage, type Package } from "./package.ts";
import { isRootContext, observeSelinux, readSelinux, selinuxDetails, selinuxSummary, type SelinuxCheck } from "./selinux.ts";
import { remountVendor, type MountMode } from "./vendor.ts";

export type Step = "check" | "prepare" | "upload" | "commit" | "start" | "health" | "finish";

export interface GogState extends Identity {
  permissive: boolean;      // G3: SELinux made permissive for the install. N3: always false — it
                            // installs under Enforcing through the two-domain route (vendor.ts).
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

/** SELinux state for fw 01.00.1600: physical addresses of the kernel's enforce word, written only
 *  when the word reads one of these signatures (a wrong address is skipped, never written). */
const SELINUX = { addrs: ["0x17b6648", "0x17e6888"], sigs: ["0x01000100", "0x01000000"], enforceOffset: 1 };

/** tinkerglass' contract: health_check_s 35, plus the stock UI's settle time and margin. */
const HEALTH_TIMEOUT_MS = 90_000;
const START_GRACE_MS = 5000;
// The N3 session is launched over the one-shot service lane, not a persistent shell, so it can take
// longer to appear in `tgd status`; don't give up before this.
const N3_START_GRACE_MS = 20_000;
// N3 service-lane result capture. The log-export lane only confirms it processed the injected
// string (0xe8/0x00), never the command's own exit; so a command writes its combined output and
// `$?` to a sentinel that the ADB shell (su:s0) reads back — the way OpenDJI's rce_cmd recovers an
// exit code, instead of marching on blind.
//
// The sentinel dir must be writable by the lane's domain, u:r:dji_services:s0. That rules out
// /data/local/tmp (shell_data_file: dji_services is denied). We probe these in order and keep the
// first the lane can actually write (confirmed by reading it back over ADB): /data/dji is DJI's own
// core_data_file_type (dji_domain has full rights, per the runtime's contract note), then the
// upload stage, then the boot-trigger cache. If none is writable, the lane cannot deliver files on
// this device and we say so rather than guess.
const SVC_DIRS = ["/data/dji", "/data/raven/stage", "/cache/upgrade_test"];
// Short names on purpose: the dji_blackbox injection truncates its client string around ~143 bytes
// (the stock parser's buffer size), and anything past that is silently not executed. We invoke the
// command from inside `base` (cd), so these stay relative and the whole lane string fits.
const SVC_OUT_NAME = ".rvo";
const SVC_ERR_NAME = ".rve";
const SVC_RC_NAME = ".rvr";
const SVC_BEGIN_NAME = ".rvb";
const SVC_PROBE_NAME = ".rvw";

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
  private svcBase?: string;   // the sentinel dir the service lane can write (serviceBase), per connection
  private adbOpts: AdbOpts;
  enable: typeof enableAdbOverUsb = enableAdbOverUsb;   // the service lane enable (tests replace it)
  n3Service: typeof runN3ServiceCommand = runN3ServiceCommand;   // dji_services write lane (tests replace it)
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
    this.svcBase = undefined;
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

  /** Run one command as uid 0 in u:r:dji_services:s0 over the service lane (the N3 write side of
   *  the two-domain install). Throws on a missing lane or a refused command. */
  private async service(cmd: string): Promise<void> {
    const usb = this.need().usb;
    if (!usb) throw new Error("The N3 service lane is not available: reconnect the goggles over USB and try again.");
    const r = await this.n3Service(usb, cmd);
    if (r.error) throw new Error(r.error);   // success is any processed reply (0xe8 or 0x00), not just 0x00
  }

  /** The first sentinel dir the service lane can actually write, confirmed by reading it back over
   *  ADB (su:s0). Cached per connection. Throws when the lane can write none of them — then it
   *  cannot deliver files on this device at all, which is itself the finding. */
  private async serviceBase(log: (s: string) => void): Promise<string> {
    if (this.svcBase) return this.svcBase;
    const dev = this.need();
    // one lane round trip stamps a marker (its shell PID) into every candidate, failures ignored
    await this.service(SVC_DIRS.map((d) => `echo $$ >${d}/${SVC_PROBE_NAME} 2>/dev/null`).join("; "));
    for (const d of SVC_DIRS) {
      const probe = `${d}/${SVC_PROBE_NAME}`;
      const got = (await dev.sh(`cat ${probe} 2>/dev/null`)).out.trim();
      await dev.sh(`rm -f ${probe} 2>/dev/null`);
      if (/^\d+$/.test(got)) { this.svcBase = d; log(`service lane writes ${d}`); return d; }
    }
    throw new Error(
      "the N3 service lane could not write any readable location (" + SVC_DIRS.join(", ") + "): " +
      "dji_services cannot deliver files on this device, so the install cannot use the service lane here.");
  }

  /** Run a command over the service lane and recover its real combined output and exit code. The
   *  command's stdout/stderr and `$?` go to a sentinel the lane can write (serviceBase), read back
   *  over ADB; the lane's "processed" reply alone never told us whether the command itself worked.
   *  Throws when the lane refuses, cannot deliver files, or no exit code can be read back. */
  private async serviceRun(cmd: string, log: (s: string) => void): Promise<{ rc: number; out: string }> {
    const dev = this.need();
    const base = await this.serviceBase(log);
    const beginPath = `${base}/${SVC_BEGIN_NAME}`, outPath = `${base}/${SVC_OUT_NAME}`;
    const errPath = `${base}/${SVC_ERR_NAME}`, rcPath = `${base}/${SVC_RC_NAME}`;
    await dev.sh(`rm -f ${beginPath} ${outPath} ${errPath} ${rcPath}`);
    // Keep the lane string short: `cd` into base so the sentinels are bare relative names, since the
    // injection truncates past ~143 bytes and then runs nothing (that is what ate the longer commit
    // string — its leading `echo` never ran either). Only constructs the lane is known to run: a
    // `begin` marker, the command with separate stdout/stderr redirects, then `$?`.
    await this.service(`cd ${base}; echo 1 >${SVC_BEGIN_NAME}; ${cmd} >${SVC_OUT_NAME} 2>${SVC_ERR_NAME}; echo $? >${SVC_RC_NAME}`);
    let rc: number | null = null;
    for (let i = 0; i < 6 && rc === null; i++) {
      const v = (await dev.sh(`cat ${rcPath} 2>/dev/null`)).out.trim();
      if (/^-?\d+$/.test(v)) rc = parseInt(v, 10);
      else await wait(300);
    }
    const out = (await dev.sh(`cat ${outPath} 2>/dev/null`)).out;
    const err = (await dev.sh(`cat ${errPath} 2>/dev/null`)).out;
    if (rc === null) {
      const began = (await dev.sh(`cat ${beginPath} 2>/dev/null`)).out.trim() === "1";
      const detail = began
        ? "the command started but never finished — it hung or killed the lane shell before its exit code"
        : "the lane did not run the command at all (the injected string was not executed as written)";
      const tail = (err.trim() || out.trim()).slice(-300);
      throw new Error(`the N3 service command gave no exit code — ${detail}. Output: ${tail || "(none)"}`);
    }
    return { rc, out: out.trim() ? out : err };   // tgd prints its JSON to stdout; fall back to stderr
  }

  /** A staged/installed tgd command over the service lane, verified like `this.tgd()` on the G3:
   *  parses tgd's JSON and throws tgd's own error when it failed, instead of proceeding from a
   *  blind lane into a health timeout. */
  private async serviceTgd(label: string, cmd: string, log: (s: string) => void): Promise<Record<string, unknown>> {
    let rc: number, out: string;
    try { ({ rc, out } = await this.serviceRun(cmd, log)); }
    catch (e) { throw new Error(`tgd ${label}: ${e instanceof Error ? e.message : e}`); }
    const j = parseJson(out);
    if (rc !== 0 || !j || j.ok !== true) {
      const why = j && typeof j.error === "string" ? j.error : (out.trim().slice(-300) || `exit ${rc}`);
      throw new Error(`tgd ${label}: ${why}`);
    }
    return j;
  }

  /** Remount /vendor from the ADB shell (u:r:su:s0), verified through /proc/mounts. Never throws. */
  private tryRemount(mode: MountMode) {
    return remountVendor((cmd) => this.need().sh(cmd), mode);
  }

  /** Open /vendor for writing. Throws if the verified read-back is not rw: the install cannot
   *  proceed, and nothing has been written, so /vendor is left as it was. */
  private async openVendor(): Promise<void> {
    const r = await this.tryRemount("rw");
    if (!r.ok) throw new Error(`Could not remount /vendor read-write (now ${r.observed}${r.out ? `: ${r.out}` : ""}).`);
  }

  /** Restore /vendor to read-only, retrying once. Warns but never throws: a transient read-back must
   *  not turn a healthy install into a failure, yet /vendor must never be left writable in silence. */
  private async closeVendor(log: (s: string) => void): Promise<void> {
    let r = await this.tryRemount("ro");
    if (!r.ok) r = await this.tryRemount("ro");
    if (!r.ok) log(`WARNING: /vendor is still ${r.observed} and should be read-only — reboot the goggles to restore it (${r.out || "no mount output"}).`);
  }

  /** Permissive until the next reboot (installing needs it); fw 01.00.1600 only. G3 route. */
  private async makePermissive(): Promise<boolean> {
    if ((await this.selinuxMode()) === "Permissive") return true;
    const dev = this.need();
    for (const a of SELINUX.addrs) {
      const v = (await dev.sh(`busybox devmem ${a} 32 2>&1`)).out.trim().toLowerCase();
      if (!SELINUX.sigs.includes(v)) continue;
      const target = "0x" + (parseInt(a, 16) + SELINUX.enforceOffset).toString(16);
      await dev.sh(`busybox devmem ${target} 8 0x00`);
      for (let i = 0; i < 10; i++) { if ((await this.selinuxMode()) === "Permissive") return true; await wait(300); }
    }
    return false;
  }

  async state(): Promise<GogState> {
    const dev = this.need();
    const response = await dev.sh(IDENTITY_QUERY);
    const id = identify(response.code === 0 ? response.out : "");
    if ((id.model !== "G3" && id.model !== "N3") || !id.firmwareOk) return detectionOnly(id);
    const { firmwareOk } = id;
    // The G3 is made permissive for the install. The N3 cannot be (setenforce is denied and it has
    // no devmem write of the enforce word): it installs under Enforcing via the two-domain route,
    // so readiness there is a root ADB shell (u:r:su:s0) plus the dji_services write lane, not a
    // permissive state. SELinux is read for diagnostics only on the N3.
    let permissive = false, ready: boolean, readyReason: string | undefined;
    if (id.model === "N3") {
      this.lastSelinux = await observeSelinux((cmd) => dev.sh(cmd));
      const root = isRootContext(this.lastSelinux), lane = !!dev.usb;
      ready = root && lane;
      readyReason = !root
        ? "RAVEN needs a root ADB shell on the N3 (u:r:su:s0). The connected shell is not root: open the N3's root ADB and connect again."
        : !lane
        ? "RAVEN needs the N3 service lane to write /vendor from dji_services under SELinux Enforcing. Reconnect the goggles over USB and try again."
        : undefined;
    } else {
      permissive = await this.makePermissive();
      ready = permissive;
      readyReason = permissive ? undefined : selinuxSummary(this.lastSelinux);
    }
    const probe = parseProbe((await dev.sh(PROBE)).out);
    const mode = classify(probe);
    const s = probe.raven.status;
    const installed = !!s?.installed;
    return {
      ...id, permissive, ready, readyReason, selinux: this.lastSelinux, mode,
      other: probe.tinkerglass.present ? `tinkerglass ${probe.tinkerglass.status?.version ?? ""}`.trim()
        : probe.tinkerglass.partial ? "tinkerglass (incomplete uninstall)"
        : probe.tinkerglass.usbActive ? "tinkerglass USB"
        : probe.natartos.present ? "natartos" : null,
      raven: installed ? s?.mods?.find((m) => m.kind === "mod")?.version ?? s?.version ?? "?" : null,
      // N3 boot start is unavailable (its boot hook is unverified): RAM trial or non-persistent install only
      dir: installed ? s?.dir ?? null : null, ram: !!s?.ram, bootStart: !!s?.armed, bootStartPossible: firmwareOk && id.model === "G3",
      running: !!s?.session?.running, lastBoot: s?.last_boot ?? null, lastCrash: s?.last_crash ?? null,
    };
  }

  /** Ensure the install may proceed — the G3 permissive, or the N3's two-domain prerequisites — and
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

  private async upload(pkg: Package, o: RunOpts) {
    const dev = this.need();
    const dirs = new Set<string>([`${RAVEN.stage}/files`]);
    for (const f of pkg.files) dirs.add(`${RAVEN.stage}/files/${f.path}`.replace(/\/[^/]+$/, ""));
    // the only directories host code creates (the ADB shell has umask 000): tgd normalises the
    // rest of the tree at commit and removes the stage afterwards
    const m = RAVEN.treeMode;
    const r = await dev.sh(`umask 022; { [ -d ${RAVEN.data} ] || mkdir -m ${m} ${RAVEN.data}; } && rm -rf ${RAVEN.stage} && ` +
      `mkdir -m ${m} ${RAVEN.stage} && mkdir -p ${[...dirs].map(shq).join(" ")}`);
    if (r.code !== 0) throw new Error(`cannot prepare ${RAVEN.stage}: ${r.out.trim().slice(-200)}`);
    const total = pkg.files.reduce((n, f) => n + f.size, 0);
    let done = 0;
    for (const f of pkg.files) {
      await dev.push(`${RAVEN.stage}/files/${f.path}`, f.data, f.mode);
      done += f.size;
      o.progress(done, total);
    }
    await dev.push(`${RAVEN.stage}/index`, new TextEncoder().encode(pkg.index), 0o644);
    await dev.sh(`chmod 755 ${RAVEN.stageTgd}`);
  }

  /** Start the session as at boot: tgd in the stock UI's domain (`su` may runcon into it only
   *  while permissive). init knows our service only after a boot trigger made it parse the rc. */
  private async startSession() {
    await this.tgd("start --detach", `runcon ${RAVEN.sessionDomain} ${RAVEN.tgd}`);
  }

  private async waitHealthy(log: (s: string) => void, graceMs: number = START_GRACE_MS): Promise<TgdStatus | null> {
    const t0 = Date.now();
    let last: TgdStatus | null = null, seen = false, told = false;
    while (Date.now() - t0 < HEALTH_TIMEOUT_MS) {
      await wait(1000);
      try { last = await this.status(); } catch (e) { log(`waiting: ${e instanceof Error ? e.message : e}`); continue; }
      if (healthy(last)) return last;
      if (last?.session?.running) {
        seen = true;
        if (!told && /ui=\d+/.test(last.session.info ?? "") && !/ui=0\b/.test(last.session.info ?? "")) {
          told = true;
          log("the modded UI is up; tgd checks its health 35 s after it started…");
        }
      } else if (seen || Date.now() - t0 >= graceMs) return last;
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

  // The N3 installs under SELinux Enforcing with the two-domain route (vendor.ts): su:s0 opens
  // /vendor read-write, dji_services performs the writes it is denied (tgd commit/finalize/rollback
  // and the session start, over the service lane), su:s0 verifies and closes /vendor read-only.
  // /vendor is never left writable, even when a step fails.
  private async installN3(bundle: Bundle, o: RunOpts): Promise<RunResult> {
    const { log } = o;
    const ram = o.target === "ram";

    o.step("prepare");
    const pkg = await this.package(bundle);
    log(`package ${pkg.dir}: ${pkg.files.length} files checked`);
    const before = await this.status().catch(() => null);
    if (before?.session?.running) {
      log("stopping the running RAVEN session…");
      await this.service(`${RAVEN.tgd} stop`).catch((e) => log(`stop: ${e instanceof Error ? e.message : e}`));
    }

    o.step("upload");
    log(`uploading ${pkg.files.length} files…`);
    await this.upload(pkg, o);

    o.step("commit");
    log("installing under SELinux Enforcing (two-domain: /vendor opened read-write, written from dji_services, closed read-only)…");
    const previous = before?.dir ?? (typeof before?.version === "string" ? before.version : null);
    let open = false;
    try {
      await this.openVendor(); open = true;
      // Verified over the lane: if the /vendor write is denied (the N3's open question), tgd's own
      // error surfaces here — not 90 s later as a bare health timeout with tgd missing from /vendor.
      const commit = await this.serviceTgd("commit", `${RAVEN.stageTgd} commit ${RAVEN.stage}${ram ? " --ram" : ""}`, log);
      log(`committed ${typeof commit.dir === "string" ? commit.dir : pkg.dir}`);
      await this.need().sh(`${RAVEN.tgd} journal ${shq(`${ram ? "RAM install" : "install"} ${pkg.dir} by the web flasher (N3 two-domain)`)} >/dev/null 2>&1`);

      o.step("start");
      log("starting RAVEN…");
      // Launched over the one-shot log-export shell, which exits as soon as it replies: detach into
      // its own session (setsid) and background it so the session is not reaped with that shell.
      await this.service(`setsid ${RAVEN.tgd} start --detach </dev/null >/dev/null 2>&1 &`);

      o.step("health");
      const after = await this.waitHealthy(log, N3_START_GRACE_MS);

      if (healthy(after)) {
        o.step("finish");
        if (previous && !ram) { await this.service(`${RAVEN.tgd} finalize`); log(`removed the previous version ${previous}`); }
        await this.closeVendor(log); open = false;
        log(`${pkg.dir} is running and healthy`);
        return { ok: true, rolledBack: false, dir: pkg.dir };
      }

      const error = notHealthy(before, after);
      log(error);
      // N3 bring-up diagnostics: what did tgd actually report, so we can tell a session that never
      // started from one that started but is not (yet) healthy.
      log(`tgd reports: running=${!!after?.session?.running}, health="${after?.session?.info ?? "none"}"` +
        `${after?.index_error ? `, index_error=${after.index_error}` : ""}${after?.last_crash ? `, last_crash=${after.last_crash}` : ""}`);
      const dump = await this.need().sh(`${RAVEN.tgd} status 2>&1`).catch(() => null);
      if (dump?.out?.trim()) log(`tgd status: ${dump.out.trim().slice(-700)}`);
      let rolledBack = false;
      if (previous && !ram) {
        log(`rolling back to ${previous}…`);
        try {
          await this.service(`${RAVEN.tgd} stop`).catch(() => {});
          await this.service(`${RAVEN.tgd} rollback`);
          rolledBack = true;
          await this.service(`${RAVEN.tgd} start --detach`).catch(() => {});
        } catch (e) { log(`rollback failed: ${e instanceof Error ? e.message : e}`); }
      } else {
        await this.service(`${RAVEN.tgd} stop`).catch(() => {});
      }
      await this.closeVendor(log); open = false;
      return { ok: false, rolledBack, error };
    } finally {
      // never leave /vendor writable, whatever failed above
      if (open) await this.closeVendor(log);
    }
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
    await this.upload(pkg, o);

    o.step("commit");
    log(ram ? "installing into RAM…" : "installing (atomic swap, /vendor read-only afterwards)…");
    const commit = await this.tgd(`commit ${RAVEN.stage}${ram ? " --ram" : ""}`, RAVEN.stageTgd);
    const previous = typeof commit.previous === "string" ? commit.previous : null;
    await this.need().sh(`${RAVEN.tgd} journal ${shq(`${ram ? "RAM install" : "install"} ${pkg.dir} by the web flasher`)} >/dev/null 2>&1`);

    o.step("start");
    log("starting RAVEN…");
    await this.startSession();

    o.step("health");
    const after = await this.waitHealthy(log);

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
    if (!(await this.status())) { log("RAVEN is not installed"); return; }
    log(purge ? "removing RAVEN and its saved channels…" : "removing RAVEN (saved channels are kept)…");
    if (st.model === "N3") {
      // Removing /vendor/raven is a /vendor write: the two-domain route again (vendor.ts).
      let open = false;
      try {
        await this.service(`${RAVEN.tgd} stop`).catch(() => {});
        await this.openVendor(); open = true;
        await this.service(`${RAVEN.tgd} uninstall${purge ? " --purge" : ""}`);
      } finally {
        if (open) await this.closeVendor(log);
      }
      log("removed; the stock UI is running");
      log("restart the goggles once to finish (radio fully stock)");
    } else {
      const r = await this.tgd(`uninstall${purge ? " --purge" : ""}`);
      log(`removed${r.ram ? " (including the RAM try)" : ""}; the stock UI is running`);
      log("restart the goggles once to finish (radio fully stock, SELinux back to normal)");
    }
  }

  async setBootStart(on: boolean) {
    const st = await this.requireReady();
    if (st.model === "N3") throw new Error("Start at power-on is not available on the Goggles N3.");
    await this.tgd(on ? "arm" : "disarm");
  }

  async leaveRam() {
    const dev = this.need();
    const id = identify((await dev.sh(IDENTITY_QUERY)).out);
    if (id.model === "N3") {
      // The RAM trial's session runs in dji_services and the current symlink lives under /vendor:
      // end it over the service lane with /vendor briefly open (two-domain).
      let open = false;
      try { await this.openVendor(); open = true; await this.service(`${RAVEN.tgd} leave-ram`); }
      finally { if (open) await this.closeVendor(() => {}); }
    } else {
      await this.tgd("leave-ram");
    }
  }

  async close() { await this.dev?.close(); this.dev = undefined; }
}

class MockGoggles implements Goggles {
  readonly mock = true;
  constructor(kind: MockKind = "clean") {
    if (kind === "n3") Object.assign(this.s, { model: "N3", firmware: models.N3.firmware, bootStartPossible: false, permissive: false });
    if (kind === "installed") Object.assign(this.s, { raven: "0.2.9", dir: "v0.2.9-1a2b3c4d", bootStart: true, running: true, lastBoot: "ok" });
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
  async setBootStart(on: boolean) { await wait(200); this.s.bootStart = on; }
  async leaveRam() { await wait(300); Object.assign(this.s, { ram: false, raven: null, dir: null, running: false }); }
  async close() {}
}

export type MockKind = "n3" | "clean" | "installed" | "tinkerglass";
export const makeGoggles = (mock: boolean, kind: MockKind = "clean"): Goggles =>
  (mock ? new MockGoggles(kind) : new RealGoggles());
