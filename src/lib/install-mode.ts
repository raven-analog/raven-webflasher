// What is on the goggles, and whether RAVEN can go on. For now RAVEN supports fully stock goggles
// only (this flasher installs it, with its own small runtime); adding RAVEN to tinkerglass is
// planned. Anything else is not supported, so the flasher installs nothing next to it:
//   standalone  stock goggles, or goggles with this flasher's RAVEN on them (install again,
//               update, remove)
//   blocked     tinkerglass (use the tinkerglass route), natartos running, or signs of any other
//               mod: a library preloaded into the goggles' UI that isn't RAVEN's, a program running
//               from writable storage, a saved boot command that isn't RAVEN's
// The firmware (stock 01.00.1600 only) is checked by goggles.ts.
// One shell round trip gathers the facts (`PROBE`); `classify` decides, without device access.

/** RAVEN's runtime on the goggles (standalone/contract/device.json in raven-analog/raven). */
export const RAVEN = {
  root: "/vendor/raven",
  tgd: "/vendor/raven/current/bin/tgd",
  data: "/data/raven",
  stage: "/data/raven/stage",
  stageTgd: "/data/raven/stage/files/bin/tgd",
  sessionDomain: "u:r:dji_services:s0",
  treeMode: "0771",
} as const;

/** N3 RAM-daemon trial runtime (raven-analog/raven ram_descriptor): the trial stages the receiver
 *  bins under /data/raven/ram and launches them under the root ADB shell; analog_view draws VIDEO0
 *  itself. (The separate permanent N3 route keeps its tree in /data/raven/current and flat
 *  /vendor/raven_* files; see n3-scripts.ts.) These stable defaults let `state` detect a running
 *  trial before a build (whose own `ram` descriptor is authoritative) has been chosen. */
export const RAVEN_N3 = {
  root: "/data/raven/ram",
  dataRoot: "/data/raven",
  run: "/data/raven/run",
  ipc: "/data/raven/run/raven-analog",
  status: "/data/raven/run/raven-analog/analog.status",
  version: "/data/raven/ram/version",
  entry: "mods/twotoz_analog/bin/analog_view",
  daemon: "mods/twotoz_analog/bin/rk_analogd",
  fonts: "lib/ui",
  process: "analog_view",
} as const;

/** Other mod platforms for DJI Goggles 3 (functional paths on the goggles). */
export const OTHERS = {
  tinkerglassTgd: "/vendor/tinkerglass/current/bin/tgd",
  tinkerglassRoot: "/vendor/tinkerglass",
  natartos: "/vendor/natartos",
} as const;

/** DJI's saved-command slot that boot start uses (one slot: a command in it that isn't ours belongs
 *  to another mod, or to DJI's own update flow; either way nothing is installed until it's gone). */
export const BOOT_CMD = "/cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD";

const M = {
  raven: "@@RAVEN_ON", noRaven: "@@RAVEN_OFF", tg: "@@TG_ON", noTg: "@@TG_OFF", nat: "@@NAT_DIR", natRun: "@@NAT_RUNNING",
  usb: "@@USB", partial: "@@PARTIAL",
  preload: "@@PRELOAD", programs: "@@PROGRAMS", bootCmd: "@@BOOTCMD", end: "@@END",
};

/** Writable places a stock system never runs programs from. */
const WRITABLE = "^/(data|cache|tmp|mnt|sdcard|storage|blackbox)/";

export const PROBE = [
  `if [ -x ${RAVEN.tgd} ]; then echo ${M.raven}; ${RAVEN.tgd} status 2>&1; else echo ${M.noRaven}; fi`,
  `if [ -x ${OTHERS.tinkerglassTgd} ]; then echo ${M.tg}; ${OTHERS.tinkerglassTgd} status 2>&1; else echo ${M.noTg}; fi`,
  // tinkerglass #153: uninstall can remove current/bin/tgd while its USB service lives on.
  `if [ -L ${OTHERS.tinkerglassRoot}/current ] || [ -e ${OTHERS.tinkerglassRoot}/current ] || [ -e ${OTHERS.tinkerglassRoot}/boot.rc ]; then echo ${M.partial}; fi`,
  `echo ${M.usb}; getprop sys.usb.config; getprop sys.usb.state; getprop init.svc.tinkerglass_usbd; pidof tg-usbd >/dev/null && echo running`,
  `[ -d ${OTHERS.natartos} ] && echo ${M.nat}`,
  // natartos has no init script: it runs only when a tool started inject.sh from a shell (the
  // pattern can't match this grep's own command line)
  `grep -qs 'natartos/inje[c]t.sh' /proc/[0-9]*/cmdline && echo ${M.natRun}`,
  // the stock UI's environment: a mod hooks it with LD_PRELOAD (RAVEN's runtime does too)
  `echo ${M.preload}; for p in $(pidof dji_glasses); do tr '\\0' '\\n' < /proc/$p/environ 2>/dev/null | grep '^LD_PRELOAD='; done`,
  `echo ${M.programs}; for e in /proc/[0-9]*/exe; do readlink $e; done 2>/dev/null | grep -E '${WRITABLE}' | sort -u | head -n 20`,
  `echo ${M.bootCmd}; head -c 600 ${BOOT_CMD} 2>/dev/null | tr '\\n' ' '; echo`,
  `echo ${M.end}`,
].join("; ");

/** `tgd status` (RAVEN's runtime and tinkerglass print the same shape). */
export interface TgdStatus {
  ok?: boolean; tgd?: string; installed?: boolean; version?: string; dir?: string; ram?: boolean; armed?: boolean;
  boot_start_installed?: boolean; boot_trigger?: boolean | null; index_error?: string; tree?: string | null;
  mods?: { id: string; version: string; kind: "core" | "mod" }[]; other_versions?: string[];
  attempts?: number; attempts_max?: number; disabled?: boolean;
  last_boot?: string | null; last_crash?: string | null;
  session?: { running: boolean; info: string | null; health: string | null };
}

export interface Probe {
  raven: { present: boolean; status: TgdStatus | null; text: string };
  complete: boolean;
  tinkerglass: { usbActive: boolean; partial: boolean; present: boolean; status: TgdStatus | null; text: string };
  natartos: { present: boolean; running: boolean };
  /** LD_PRELOAD entries of the running stock UI */
  preload: string[];
  /** programs running from writable storage */
  programs: string[];
  /** the saved boot command (empty when none) */
  bootCmd: string;
}

function json(text: string): TgdStatus | null {
  const line = text.split("\n").filter((l) => l.trim().startsWith("{")).pop();
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

function between(out: string, a: string, b: string[]): string {
  const i = out.indexOf(a);
  if (i < 0) return "";
  const rest = out.slice(i + a.length);
  const j = Math.min(...b.map((m) => rest.indexOf(m)).filter((k) => k >= 0), rest.length);
  return rest.slice(0, j).trim();
}

export function parseProbe(out: string): Probe {
  const all = Object.values(M);
  const rText = between(out, M.raven, all), tText = between(out, M.tg, all);
  return {
    complete: out.includes(M.usb) && out.trimEnd().endsWith(M.end),
    raven: { present: out.includes(M.raven), status: out.includes(M.raven) ? json(rText) : null, text: rText },
    tinkerglass: {
      present: out.includes(M.tg), status: out.includes(M.tg) ? json(tText) : null, text: tText,
      partial: !out.includes(M.tg) && out.includes(M.partial),
      usbActive: between(out, M.usb, all).split(/[\s,]+/).some(v => ["tinkerglass", "running", "restarting"].includes(v)),
    },
    natartos: { present: out.includes(M.nat), running: out.includes(M.natRun) },
    preload: between(out, M.preload, all).split(/\s+/).flatMap((l) => l.replace(/^LD_PRELOAD=/, "").split(":")).filter(Boolean),
    programs: between(out, M.programs, all).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("/")),
    bootCmd: between(out, M.bootCmd, all),
  };
}

export type InstallMode =
  | { route: "standalone"; note?: string }
  | { route: "blocked"; reason: string };

const NOT_SUPPORTED = " For now RAVEN supports fully stock goggles only: remove that mod " +
  "(or restore stock firmware), restart the goggles, then connect again.";
const ours = (path: string) =>
  path.startsWith(`${RAVEN.root}/`) || path.startsWith(`${RAVEN.data}/`) ||
  path.startsWith("/vendor/raven_") || path === "/vendor/n3_hide_gui.so";

/** Signs of a mod that is neither RAVEN nor tinkerglass, or null. */
function UNSUPPORTED(p: Probe): string | null {
  const pre = p.preload.filter((l) => !ours(l));
  if (pre.length) return `Another mod is loaded into the goggles' UI (${pre.slice(0, 3).join(", ")}).${NOT_SUPPORTED}`;
  const prog = p.programs.filter((l) => !ours(l));
  if (prog.length) return `Programs that are not part of the stock firmware are running (${prog.slice(0, 3).join(", ")}).${NOT_SUPPORTED}`;
  // tgd's own test (boot.c foreign_pending): the stock reader runs a block holding the marker
  const cmd = p.bootCmd.trim();
  if (cmd.includes("upgrade_test") && !cmd.includes(`${RAVEN.root}/`) && !cmd.includes(`${RAVEN.data}/`) && !cmd.includes("dji.raven.boot"))
    return `A boot command that isn't RAVEN's is saved on the goggles (${cmd.slice(0, 120)}). It belongs to another mod or to a ` +
      "firmware update that hasn't finished: restart the goggles (a pending DJI update completes on the next boot), then connect again." +
      " If it stays, another mod saved it." + NOT_SUPPORTED;
  return null;
}

export function classify(p: Probe): InstallMode {
  if (!p.complete)
    return { route: "blocked", reason: "The goggles check was interrupted. Reconnect and check again." };
  // An empty mount point or an unused version directory alone is harmless.
  if (p.tinkerglass.present) {
    const v = p.tinkerglass.status?.version;
    const running = p.tinkerglass.status?.session?.running;
    return { route: "blocked", reason:
      `tinkerglass${v ? ` ${v}` : ""} is on these goggles${running ? " and running" : ""}. tinkerglass isn't supported yet: support for adding RAVEN to tinkerglass is coming later. ` +
      "For now: remove tinkerglass with its own app (Uninstall), restart the goggles, then connect again." };
  }
  if (p.tinkerglass.partial)
    return { route: "blocked", reason: "The tinkerglass uninstall appears incomplete. Finish uninstalling with the tinkerglass app, restart the goggles, then connect again." };
  if (p.tinkerglass.usbActive)
    return { route: "blocked", reason: "tinkerglass USB is still active after removal. Power the goggles off and back on, then reconnect. If this persists, check USB mode in the tinkerglass app." };
  if (p.natartos.running)
    return { route: "blocked", reason: "natartos is running on these goggles. Restart the goggles (it does not start by itself), then connect again." };
  const unknown = UNSUPPORTED(p);
  if (unknown) return { route: "blocked", reason: unknown };
  const nat = p.natartos.present ? "natartos' files are on these goggles (inactive: it never starts by itself); RAVEN leaves them alone." : undefined;
  if (!p.raven.present) return nat ? { route: "standalone", note: nat } : { route: "standalone" };
  // RAVEN's own install never blocks: an install runs the new version's tgd from the upload, so
  // installing again is how a damaged one is repaired
  const s = p.raven.status;
  if (!s) return { route: "standalone", note: `RAVEN's runtime is there but did not answer (${p.raven.text.slice(-160) || "no output"}). Installing again repairs it.` };
  if (s.index_error) return { route: "standalone", note: `RAVEN's install is damaged (${s.index_error}). Installing again repairs it.` };
  return { route: "standalone" };
}
