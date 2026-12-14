import { test } from "node:test";
import assert from "node:assert/strict";
import { RealGoggles } from "../src/lib/goggles.ts";

// G3: SELinux is permissive, so the whole install runs over the ADB shell (g.tgd).
async function install(after) {
  const g = new RealGoggles();
  const steps = [], commands = [];
  g.pkgs.set("test", { dir: "test", files: [] });
  g.upload = g.startSession = async () => {};
  g.state = async () => ({ mode: { route: "standalone" }, model: "G3", firmware: "01.00.1600", firmwareOk: true, ready: true });
  g.status = async () => ({ last_crash: "old crash" });
  g.need = () => ({ sh: async () => {} });
  g.tgd = async cmd => { commands.push(cmd); return {}; };
  g.waitHealthy = async () => after;
  const result = await g.run({ build: { id: "test", firmware: ["01.00.1600"], standalone: {} } }, {
    target: "vendor", bootStart: true, log() {}, step: s => steps.push(s), progress() {},
  });
  return { result, steps, commands };
}

test("a fresh crash fails at health and never arms boot", async () => {
  const { result, steps, commands } = await install({ last_crash: "signal 11" });
  assert.equal(result.ok, false);
  assert.match(result.error, /signal 11/);
  assert.equal(steps.at(-1), "health");
  assert.ok(!commands.includes("arm"));
});

test("a timeout does not blame a previous crash", async () => {
  const { result } = await install({ last_crash: "old crash" });
  assert.doesNotMatch(result.error, /old crash/);
});

test("only a healthy session advances to finish and arms boot", async () => {
  const { result, steps, commands } = await install({ session: { running: true, info: "healthy=1" } });
  assert.equal(result.ok, true);
  assert.equal(steps.at(-1), "finish");
  assert.ok(commands.includes("arm"));
});

// N3: a non-persistent RAM-daemon trial. The receiver bins and fonts are staged on /data under the
// root ADB shell and analog_view is launched from there — no /vendor write, no SELinux toggle.
function n3Package() {
  const f = (path, size) => ({ path, mode: 0o644, label: "file", sha256: "", size, data: new Uint8Array(size) });
  return { dir: "v0.1.7-abc1234", index: "", version: "0.1.7", id: "abc12345", files: [
    f("mods/twotoz_analog/bin/analog_view", 10),
    f("mods/twotoz_analog/bin/rk_analogd", 10),
    f("mods/twotoz_analog/assets/raven_logo.rgba", 5),
    f("lib/ui/body.tgf", 5),
    f("bin/tgd", 5),          // in the package but not staged on the N3 (not under a push prefix)
    f("core/display.so", 5),  // likewise
  ] };
}
const N3_RAM = {
  root: "/data/raven/ram", data_root: "/data/raven", run_root: "/data/raven/run",
  ipc: "/data/raven/run/raven-analog", push: ["mods/twotoz_analog/", "lib/ui/"],
  entry: "mods/twotoz_analog/bin/analog_view", daemon: "mods/twotoz_analog/bin/rk_analogd",
  fonts: "lib/ui", args: ["--freq", "5865"],
};
async function installN3Ram(up, { ram = N3_RAM } = {}) {
  const g = new RealGoggles();
  const steps = [], sh = [], pushed = [], logs = [];
  g.pkgs.set("test", n3Package());
  g.state = async () => ({ mode: { route: "standalone" }, model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true });
  g.need = () => ({
    sh: async cmd => { sh.push(cmd); return { code: 0, out: "" }; },
    push: async (path) => { pushed.push(path); },
  });
  g.n3Stop = async () => { sh.push("stop"); };
  g.n3WaitUp = async () => up;
  let result, thrown;
  try {
    result = await g.run({ build: { id: "test", model: "N3", firmware: ["01.00.0900"], standalone: {}, ...(ram ? { ram } : {}) } }, {
      target: "ram", bootStart: false, log: s => logs.push(s), step: s => steps.push(s), progress() {},
    });
  } catch (e) { thrown = e; }
  return { result, thrown, steps, sh, pushed, logs };
}

test("N3 stages only the receiver bins and fonts, launches analog_view, no /vendor or SELinux", async () => {
  const { result, steps, sh, pushed } = await installN3Ram(true);
  assert.equal(result.ok, true);
  assert.equal(steps.at(-1), "finish");
  assert.equal(result.dir, "/data/raven/ram");
  // staged: the mod bins and assets and the fonts; never bin/tgd or the core .so (the /vendor payload)
  assert.ok(pushed.includes("/data/raven/ram/mods/twotoz_analog/bin/analog_view"));
  assert.ok(pushed.includes("/data/raven/ram/mods/twotoz_analog/bin/rk_analogd"));
  assert.ok(pushed.includes("/data/raven/ram/lib/ui/body.tgf"));
  assert.ok(pushed.includes("/data/raven/ram/version"));
  assert.ok(!pushed.some(p => /\/bin\/tgd$|core\/display\.so$/.test(p)), "the /vendor install payload is not staged");
  // the viewer is launched from /data with the font dir and detached
  assert.ok(sh.some(c => /TG_UI_FONTS=.*\/data\/raven\/ram\/lib\/ui.* setsid .*\/data\/raven\/ram\/mods\/twotoz_analog\/bin\/analog_view/.test(c)));
  assert.ok(sh.some(c => /chmod 755 .*analog_view.* .*rk_analogd/.test(c)));
  assert.equal(sh[0], "stop", "any earlier trial is stopped first");
  // nothing touches /vendor, a remount or SELinux
  assert.ok(!sh.some(c => /\/vendor|remount|setenforce|devmem|tgd commit/.test(c)));
});

test("N3 reports the viewer log and stops when analog_view does not come up", async () => {
  const { result, steps, sh, logs } = await installN3Ram(false);
  assert.equal(result.ok, false);
  assert.match(result.error, /did not come up/);
  assert.ok(steps.includes("health"));
  assert.ok(sh.some(c => /view\.log/.test(c)), "the viewer log is read for the reason");
  assert.equal(sh.at(-1), "stop", "a failed start is cleaned up");
  assert.ok(logs.length);
});

test("N3 refuses a build without a RAM-daemon descriptor", async () => {
  const { thrown } = await installN3Ram(true, { ram: null });
  assert.match(thrown.message, /no N3 RAM-daemon descriptor/);
});
