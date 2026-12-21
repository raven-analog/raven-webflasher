import { test } from "node:test";
import assert from "node:assert/strict";
import { RealGoggles, n3HiddenUiScript, n3HiddenUiDemoteScript } from "../src/lib/goggles.ts";
import { fastForward } from "./lane-fake.mjs";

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
async function installN3Ram(up, { ram = N3_RAM, pidAfter = 0, failLaunches = 0, t } = {}) {
  const g = new RealGoggles();
  const steps = [], sh = [], pushed = [], logs = [];
  let launched = false, launches = 0, pidChecks = 0;
  g.pkgs.set("test", n3Package());
  g.state = async () => ({ mode: { route: "standalone" }, model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true });
  g.need = () => ({
    sh: async cmd => {
      sh.push(cmd);
      if (/setsid/.test(cmd) && /analog_view/.test(cmd)) {
        launches++;
        if (launches <= failLaunches) return { code: 1, out: "launch failed\n" };
        launched = true;
        return { code: 0, out: "" };
      }
      if (/pidof analog_view/.test(cmd)) {
        if (!launched) return { code: 0, out: "" };
        if (/echo up/.test(cmd)) return { code: 0, out: "up\n" };
        pidChecks++;
        return { code: 0, out: pidChecks > pidAfter ? "4242\n" : "" };
      }
      return { code: 0, out: "" };
    },
    push: async (path) => { pushed.push(path); },
  });
  g.n3Stop = async () => { sh.push("stop"); };
  g.n3HideStockGui = async () => { sh.push("hide-gui"); };
  g.n3WaitUp = async () => up;
  let result, thrown;
  const run = async () => {
    try {
      result = await g.run({ build: { id: "test", model: "N3", firmware: ["01.00.0900"], standalone: {}, ...(ram ? { ram } : {}) } }, {
        target: "ram", bootStart: false, log: s => logs.push(s), step: s => steps.push(s), progress() {},
      });
    } catch (e) { thrown = e; }
  };
  if (t) await fastForward(t, run()); else await run();
  return { result, thrown, steps, sh, pushed, logs };
}

test("N3 hides the stock GUI, stages only the receiver bins and fonts, launches analog_view", async () => {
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
  const launch = sh.find(c => /TG_UI_FONTS=.*\/data\/raven\/ram\/lib\/ui.* setsid .*\/data\/raven\/ram\/mods\/twotoz_analog\/bin\/analog_view/.test(c));
  assert.ok(launch);
  assert.ok(/exec 3>&-.*exec "\$0" "\$@"/.test(launch), "the launch closes the shell's inherited descriptors");
  assert.ok(sh.some(c => /chmod 755 .*analog_view.* .*rk_analogd/.test(c)));
  assert.equal(sh[0], "stop", "any earlier trial is stopped first");
  assert.ok(sh.includes("hide-gui"), "the stock GUI plane is hidden before the trial");
  // staging/launch touches no /vendor, remount or SELinux (the GUI hide helper is its own step)
  assert.ok(!sh.slice(2).some(c => /\/vendor|remount|setenforce|devmem|tgd commit/.test(c)));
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

test("N3 hide script keeps the hidden dji_glasses alive after a successful hide", () => {
  const script = n3HiddenUiScript();
  const demote = n3HiddenUiDemoteScript();
  assert.match(script, /LD_PRELOAD=\/vendor\/n3_hide_gui\.so \/system\/bin\/nice -n 19 \/system\/bin\/dji_glasses/);
  assert.match(script, /while \[ \$i -lt 400 \]/);
  assert.match(script, /setsid \/system\/bin\/sh \/data\/dji\/raven_hidden_ui_demote\.sh/);
  assert.match(demote, /chrt -o -p "\$tid" 0/);
  // The process is killed once before the new hidden launch and once when hiding fails; a
  // successful hide must not kill it, so the omc_keys (5D joystick) uinput device stays present.
  assert.equal((script.match(/killall -9 dji_glasses/g) ?? []).length, 2);
  const failed = script.indexOf("if ! grep -q '^hide plane'");
  const success = script.indexOf("echo done >> /data/dji/hide_gui.log", failed);
  assert.ok(failed > 0 && success > failed);
  assert.ok(!/killall -9 dji_glasses/.test(script.slice(script.indexOf("fi", failed) + 2, success)),
    "no killall between the failure branch and the success log");
});

test("N3 stop stops the hidden stock UI before restoring the stock init service", async () => {
  const sh = [];
  const g = new RealGoggles();
  g.need = () => ({ sh: async cmd => {
    sh.push(cmd);
    if (/echo up/.test(cmd)) return { code: 1, out: "" };
    return { code: 0, out: "" };
  } });
  await g.n3Stop(N3_RAM);
  const restore = sh.at(-1);
  assert.match(restore, /pidof dji_glasses/);
  assert.match(restore, /pkill -9 -x dji_glasses/);
  assert.ok(restore.indexOf("pkill -9 -x dji_glasses") < restore.indexOf("setprop ctl.start dji_glasses"),
    "the hidden instance is killed before init starts the stock one");
});

test("N3 waits through transient empty pidof checks without relaunching analog_view", async t => {
  const { result, sh, logs } = await installN3Ram(true, { pidAfter: 2, t });
  assert.equal(result.ok, true);
  assert.equal(sh.filter(c => /setsid/.test(c)).length, 1, "no duplicate launch while pidof is briefly empty");
  assert.ok(!logs.some(s => /did not start; launching again/.test(s)));
});

test("N3 retries the launch when the launch shell reports failure", async t => {
  const { result, sh, logs } = await installN3Ram(true, { failLaunches: 1, t });
  assert.equal(result.ok, true);
  assert.equal(sh.filter(c => /setsid/.test(c)).length, 2);
  assert.ok(logs.some(s => /launch failed/.test(s)));
});

test("G3 shows drawing only for the current UI and still waits for tgd", async t => {
  const g = new RealGoggles();
  const session = (ui, health, healthy = 0) => ({
    session: { running: true, info: `mode=start tgd=50 ui=${ui} started=1 healthy=${healthy}`, health },
  });
  const report = "pid=71 loaded=5 expected=5 frames=11 t=2";
  const final = session(72, null, 1);
  const responses = [
    session(70, report), session(71, report.replace("loaded=5", "loaded=4")),
    session(71, report.replace("frames=11", "frames=0")),
    session(71, report), session(72, report), final,
  ];
  const changes = [];
  g.status = async () => responses.shift();
  const r = await fastForward(t, Promise.resolve().then(() => g.waitHealthy({
    log() {}, uiDrawing: drawing => changes.push([drawing, responses.length]),
  })));
  assert.deepEqual(changes, [[true, 2], [false, 1]]);
  assert.equal(r.value, final);
});
