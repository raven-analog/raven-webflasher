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

// N3: the signature-checked devmem preparation runs before any upload or /vendor mutation. The
// commit then runs over ADB; start/stop/rollback remain on the dji_services lane.
async function installN3(after, { before, target = "vendor", roOk = true, commitError, permissive = true } = {}) {
  const g = new RealGoggles();
  const steps = [], events = [], logs = [];
  g.pkgs.set("test", { dir: "test", files: [] });
  g.upload = async () => { events.push("upload"); };
  g.state = async () => ({ mode: { route: "standalone" }, model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true });
  g.status = async () => before ?? { last_crash: "old crash" };
  g.need = () => ({ usb: {}, sh: async () => ({ code: 0, out: "" }) });
  g.makeN3Permissive = async () => { events.push("permissive"); return permissive; };
  g.tgd = async (args) => {   // the staged tgd over su:s0 (commit); throws tgd's own error on failure
    events.push("tgd:" + args);
    if (commitError) throw new Error(`tgd commit: ${commitError}`);
    return { ok: true, dir: "test" };
  };
  g.service = async cmd => { events.push("service:" + cmd); };   // the dji_services lane (start/stop/rollback)
  g.tryRemount = async mode => {   // the verified /vendor remount seam (vendor.ts in production)
    events.push("remount:" + mode);
    const ok = mode === "rw" ? true : roOk;
    return { ok, mode, out: ok ? "" : "mount: '/vendor' not user mountable", observed: ok ? mode : "rw" };
  };
  g.waitHealthy = async () => after;
  let result, thrown;
  try {
    result = await g.run({ build: { id: "test", model: "N3", firmware: ["01.00.0900"], standalone: {} } }, {
      target, bootStart: false, log: s => logs.push(s), step: s => steps.push(s), progress() {},
    });
  } catch (e) { thrown = e; }
  return { result, thrown, steps, events, logs };
}

test("N3 install opens /vendor read-write, commits over the ADB shell, then closes it read-only", async () => {
  const { result, steps, events } = await installN3({ session: { running: true, info: "healthy=1" } });
  assert.equal(result.ok, true);
  assert.equal(steps.at(-1), "finish");
  const rw = events.indexOf("remount:rw");
  const commit = events.findIndex(e => e.startsWith("tgd:commit"));
  const start = events.findIndex(e => e.includes("start --detach"));
  assert.ok(events.indexOf("permissive") < events.indexOf("upload"), "SELinux is prepared before upload");
  assert.ok(events.indexOf("permissive") < rw, "SELinux is prepared before /vendor is opened");
  assert.ok(rw >= 0 && rw < commit, "/vendor opened read-write before the commit");
  assert.ok(commit >= 0 && commit < start, "commit runs over the ADB shell, before the start");
  assert.equal(events.at(-1), "remount:ro", "/vendor is left read-only");
  assert.ok(!events.some(e => /setenforce/.test(e)), "the denied setenforce route is never used");
});

test("N3 install stops before upload and /vendor when the guarded devmem preparation fails", async () => {
  const { thrown, events } = await installN3({ session: { running: true, info: "healthy=1" } }, { permissive: false });
  assert.match(thrown.message, /could not be made permissive/);
  assert.deepEqual(events, ["permissive"]);
});

test("N3 install always restores /vendor read-only, even when health fails", async () => {
  const { result, events } = await installN3({ last_crash: "signal 11" });
  assert.equal(result.ok, false);
  assert.equal(events.at(-1), "remount:ro");
});

test("N3 commit failure surfaces tgd's own error and closes /vendor, instead of a blind health timeout", async () => {
  // su:s0 could not write/label /vendor: the staged tgd exits non-zero with its reason, which the
  // ADB shell gives us directly — no 90 s health timeout with tgd missing from /vendor.
  const { thrown, steps, events } = await installN3({ session: { running: true, info: "healthy=1" } },
    { commitError: "cannot remount /vendor read-write" });
  assert.match(thrown.message, /tgd commit: cannot remount \/vendor read-write/);
  assert.ok(!steps.includes("health"), "it never reaches the health wait on a failed commit");
  assert.equal(events.at(-1), "remount:ro", "/vendor is still closed read-only after a failed commit");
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
