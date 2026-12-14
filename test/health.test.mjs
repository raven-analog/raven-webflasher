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

// N3: SELinux stays Enforcing, so the /vendor writes run over the dji_services service lane
// (g.service), bracketed by a su:s0 remount of /vendor (g.remount). The two-domain install.
async function installN3(after, { before, target = "vendor", roOk = true } = {}) {
  const g = new RealGoggles();
  const steps = [], events = [], logs = [];
  g.pkgs.set("test", { dir: "test", files: [] });
  g.upload = async () => { events.push("upload"); };
  g.state = async () => ({ mode: { route: "standalone" }, model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true });
  g.status = async () => before ?? { last_crash: "old crash" };
  g.need = () => ({ usb: {}, sh: async () => ({ code: 0, out: "" }) });
  g.service = async cmd => { events.push("service:" + cmd); };
  g.tryRemount = async mode => {   // the verified /vendor remount seam (vendor.ts in production)
    events.push("remount:" + mode);
    const ok = mode === "rw" ? true : roOk;
    return { ok, mode, out: ok ? "" : "mount: '/vendor' not user mountable", observed: ok ? mode : "rw" };
  };
  g.waitHealthy = async () => after;
  const result = await g.run({ build: { id: "test", model: "N3", firmware: ["01.00.0900"], standalone: {} } }, {
    target, bootStart: false, log: s => logs.push(s), step: s => steps.push(s), progress() {},
  });
  return { result, steps, events, logs };
}

test("N3 install opens /vendor read-write, writes from dji_services, then closes it read-only", async () => {
  const { result, steps, events } = await installN3({ session: { running: true, info: "healthy=1" } });
  assert.equal(result.ok, true);
  assert.equal(steps.at(-1), "finish");
  const rw = events.indexOf("remount:rw");
  const commit = events.findIndex(e => e.includes("commit"));
  const start = events.findIndex(e => e.includes("start --detach"));
  assert.ok(rw >= 0 && rw < commit, "/vendor opened read-write before any write");
  assert.ok(commit >= 0 && commit < start, "commit runs over the service lane, before the start");
  assert.equal(events.at(-1), "remount:ro", "/vendor is left read-only");
  assert.ok(!events.some(e => /setenforce/.test(e)), "SELinux is never toggled");
});

test("N3 install always restores /vendor read-only, even when health fails", async () => {
  const { result, events } = await installN3({ last_crash: "signal 11" });
  assert.equal(result.ok, false);
  assert.equal(events.at(-1), "remount:ro");
});

test("N3 rollback runs over the service lane when a previous version was present", async () => {
  const { result, events } = await installN3({ last_crash: "signal 11" },
    { before: { dir: "v-old", session: { running: true, info: "" } } });
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.ok(events.some(e => e.includes("rollback")), "rollback ran over the service lane");
  assert.equal(events.at(-1), "remount:ro");
});

test("N3 install warns, retries, and does not fail when /vendor can't be returned to read-only", async () => {
  const { result, events, logs } = await installN3({ session: { running: true, info: "healthy=1" } }, { roOk: false });
  assert.equal(result.ok, true, "a healthy install is not failed by a flaky ro read-back");
  assert.ok(logs.some(l => /WARNING/.test(l) && /read-only/.test(l)), "it warns that /vendor is still writable");
  assert.equal(events.filter(e => e === "remount:ro").length, 2, "the ro remount is retried once");
});
