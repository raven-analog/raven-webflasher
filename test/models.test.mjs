import { test } from "node:test";
import assert from "node:assert/strict";
import { GogglesAdb } from "../src/lib/adb.ts";
import { RealGoggles } from "../src/lib/goggles.ts";
import { compatible, identify, identifyLane, IDENTITY_QUERY } from "../src/lib/models.ts";
import { pack, parseAll } from "../src/lib/duml.ts";
import { fakeGoggles, fails, n3Goggles, run } from "./lane-fake.mjs";

const g3 = "e3t_zv902\ne3t\n38460\n10.00.67.17\n";
const n3 = "e3t\r\ne3t_zv300\r\n29024\r\n\r\n";
const pkg = { firmware: ["01.00.1600"], standalone: {} };

test("identify G3 and N3 from product name or device and the corresponding build", () => {
  assert.deepEqual(identify(g3), { model: "G3", firmware: "01.00.1600", firmwareOk: true });
  assert.deepEqual(identify(n3), { model: "N3", firmware: "01.00.0900", firmwareOk: true });
  assert.equal(identify(g3.replace("38460", "29024")).firmwareOk, false);
  assert.equal(identify(g3.replace("67.17", "67.18")).firmwareOk, false);
  assert.equal(identify(n3.replace("29024", "38460")).firmwareOk, false);
});

test("missing, conflicting and unrelated product IDs never select G3 by firmware alone", () => {
  for (const raw of ["", "10.00.67.17", g3.replace("e3t_zv902", "other"),
                     g3.replace("\ne3t\n", "\ne3t_zv300\n"), g3 + "extra\n"]) {
    assert.equal(identify(raw).model, "Unknown");
    assert.equal(compatible(identify(raw), pkg), false);
  }
});

const n3pkg = { model: "N3", firmware: ["01.00.0900"], standalone: {} };

test("a package is selectable only for its own model and firmware", () => {
  // a G3 build (no model, or model G3) installs on a G3 only
  assert.ok(compatible(identify(g3), pkg));
  assert.ok(compatible(identify(g3), { ...pkg, model: "G3" }));
  assert.ok(!compatible(identify(g3), { standalone: {} }));
  assert.ok(!compatible(identify(g3), { firmware: pkg.firmware }));
  assert.ok(!compatible(identify(g3), { ...pkg, firmware: ["01.00.0900"] }));
  assert.ok(!compatible(identify(n3), pkg));
  assert.ok(!compatible(identify(n3), { ...pkg, firmware: ["01.00.0900"] }));
  // an N3 build installs on an N3 on 01.00.0900 only, never on a G3
  assert.ok(compatible(identify(n3), n3pkg));
  assert.ok(!compatible(identify(g3), n3pkg));
  assert.ok(!compatible(identify(n3), { ...n3pkg, firmware: ["01.00.1600"] }));
  assert.ok(!compatible(identify(n3), { ...n3pkg, model: "G3" }));
});

test("unsupported firmware and failed queries stop after the identity read", async () => {
  for (const [out, code] of [["", 0], [g3, 1], [g3.replace("38460", "0"), 0], [n3.replace("29024", "0"), 0]]) {
    const g = new RealGoggles();
    const calls = [];
    g.need = () => ({ sh: async cmd => { calls.push(cmd); return { out, code }; } });
    const state = await g.state();
    assert.equal(state.mode.route, "blocked");
    assert.equal(state.bootStartPossible, false);
    assert.deepEqual(calls, [IDENTITY_QUERY]);
  }
});

test("a build for another model is refused before anything is uploaded", async () => {
  const g = new RealGoggles();
  // a ready N3; the stale selection is a G3 build (pkg)
  g.state = async () => ({ model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true, mode: { route: "standalone" } });
  for (const target of ["ram", "vendor"]) {
    const steps = [];
    await assert.rejects(g.run({ build: pkg }, { target, step: s => steps.push(s) }), /does not match/);
    assert.deepEqual(steps, ["check"]);
  }
});

// ---- before ADB is on: the model and firmware on the USB service lane ----

const lane = (cmd, payload, cmdset = 0) => parseAll(pack({ sender: 0x1f, receiver: 0x2a, seq: 1, flags: 0xc0, cmdset, cmd, payload }))[0];
const hex = (s) => Uint8Array.from(Buffer.from(s, "hex"));
const version = (name) => Uint8Array.of(0, 0x12, ...Buffer.from(name.padEnd(18, "\0")), 0, 0, 0xe8, 3, 0, 1, 1, 0, 0, 0xc0, 0);
// 00/4f chunk of the upgrade module's firmware document: [status][size LE][offset-from-end LE][data]
const doc = (text) => lane(0x4f, Uint8Array.of(0, text.length, 0, 0, 0, 0, 0, 0, 0, ...Buffer.from(text)));

test("the lane names the model and the firmware before ADB is on", () => {
  // LIVE N3 answers (OpenDJI tools/duml/tests, 26/11 transcript): 00/01 of module 0x1f, then of 0xbc
  assert.deepEqual(identifyLane([lane(0x01, hex("00127a7633303020676c205665722e41000000000000e8030001010000c000"))]), { model: "N3", firmware: null });
  assert.equal(identifyLane([lane(0x01, hex("00127a7633303020676c205665722e303200183e000a183e000a010000c000"))]).model, "N3");
  // LIVE 00/82 push: "ZV300", NUL-padded
  assert.equal(identifyLane([lane(0x82, hex("5a5633303000000000000000"))]).model, "N3");
  // the G3 in the 1600 update capture: 00/01 answers "zv902 gl Ver.04"
  assert.equal(identifyLane([lane(0x01, version("zv902 gl Ver.04"))]).model, "G3");
  // the tail of the firmware document
  assert.deepEqual(identifyLane([doc('<dji>\n<device id="zv300"><firmware formal="01.00.0900"/>\n</device>\n</dji>\n')]), { model: "N3", firmware: "01.00.0900" });
  assert.deepEqual(identifyLane([doc('<device><firmware formal="01.00.1600"/><module>ZV902_E3T v10.00.67.17</module></device>')]), { model: "G3", firmware: "01.00.1600" });
});

test("a lane that names both models, or neither, names none", () => {
  assert.equal(identifyLane([lane(0x01, version("zv902 gl Ver.04")), doc('<device id="zv300"><firmware formal="01.00.0900"/></device>')]).model, "Unknown");
  assert.deepEqual(identifyLane([]), { model: "Unknown", firmware: null });
  // failed and empty chunks carry nothing
  assert.deepEqual(identifyLane([lane(0x4f, Uint8Array.of(0xe0)), lane(0x4f, new Uint8Array(9))]), { model: "Unknown", firmware: null });
  // nor does another command set
  assert.deepEqual(identifyLane([lane(0x4f, Buffer.from("zv300"), 0x19)]), { model: "Unknown", firmware: null });
});

// ---- detection: pick the goggles, turn ADB on when it is off, read the identity once, disconnect ----

const adb = (out, calls) => ({ sh: async (cmd) => { calls.push(cmd); return { code: 0, out }; }, close: async () => calls.push("closed") });

test("read-only detection picks the goggles, reads the identity once and disconnects", async t => {
  let out = g3;
  const calls = [];
  t.mock.method(GogglesAdb, "on", async () => adb(out, calls));
  const g = fakeGoggles({ adb: true });
  for (const raw of [g3, n3, n3.replace("29024", "99999"), ""]) {
    out = raw; calls.length = 0;
    const st = await run(t, new RealGoggles({ usb: g.usb }).inspect("auto"));
    assert.equal(st.model, identify(raw).model);
    assert.equal(st.mode.route, "blocked");
    assert.deepEqual(calls, [IDENTITY_QUERY, "closed"]);
  }
  assert.equal(g.usb.picked, 4);
  assert.equal(g.wire.length, 0);    // ADB on: nothing goes over the service lane
});

test("ADB off: detection turns it on by the model the lane names, then reads the identity", async t => {
  let calls = [];
  t.mock.method(GogglesAdb, "on", async () => adb(n3, calls));
  t.mock.method(GogglesAdb, "allowed", async () => adb(n3, calls));   // the goggles are back with ADB
  const go = async (g, route) => {
    calls = [];
    const logs = [], st = await run(t, new RealGoggles({ usb: g.usb }).inspect(route, (s) => logs.push(s)));
    return { st, logs };
  };
  const n3g = n3Goggles();
  const a = await go(n3g, "auto");
  assert.equal(n3g.usb.picked, 1);            // the picker, once
  assert.equal(n3g.wire.length, 30);          // handshake, probe, enable
  assert.ok(a.logs.includes("ADB is off: turning it on…") && a.logs.includes("ADB is on"));
  assert.deepEqual(calls, [IDENTITY_QUERY, "closed"]);

  const g3g = fakeGoggles({ name: "zv902 gl Ver.04", firmware: "01.00.1600", onEnable: (f, reply, drop) => drop() });
  await go(g3g, "auto");
  assert.equal(g3g.wire.length, 29);          // handshake, the G3 enable
  assert.deepEqual(calls, [IDENTITY_QUERY, "closed"]);

  // the lane names no model: nothing beyond the handshake, and the user is asked to retry
  const unknown = fakeGoggles({ name: "PM420 GL", firmware: null });
  calls = [];
  const e = await fails(t, new RealGoggles({ usb: unknown.usb }).inspect("auto"));
  assert.match(e.message, /Restart the goggles/);
  assert.equal(unknown.wire.length, 28);
  assert.deepEqual(calls, []);
});

test("a dismissed picker stops detection", async t => {
  const g = fakeGoggles({ adb: true });
  g.usb.requestDevice = async () => { throw new DOMException("No device selected.", "NotFoundError"); };
  const e = await fails(t, new RealGoggles({ usb: g.usb }).inspect("auto"));
  assert.equal(e.message, "No goggles selected.");
  assert.equal(g.wire.length, 0);
});

test("detection closes the connection when the identity read fails", async t => {
  let closed = 0;
  t.mock.method(GogglesAdb, "on", async () => ({ sh: async () => { throw new Error("read failed"); }, close: async () => { closed++; } }));
  const g = fakeGoggles({ adb: true });
  const e = await fails(t, new RealGoggles({ usb: g.usb }).inspect("auto"));
  assert.match(e.message, /read failed/);
  assert.equal(closed, 1);
});

test("connect: an allowed goggles needs no picker; otherwise the G3 route, or the page's N3", async t => {
  const g = fakeGoggles(), calls = [];
  let allowed = adb(g3, calls);
  t.mock.method(GogglesAdb, "allowed", async () => allowed);
  const real = new RealGoggles({ usb: g.usb });
  await run(t, real.connect());
  assert.equal(g.usb.picked, 0);
  assert.equal(g.wire.length, 0);

  // nothing allowed: pick, then turn ADB on with the page's route
  let seen;
  real.enable = async (log, o) => { seen = o; log("sending the ADB enable…"); return "enabled"; };
  allowed = undefined;
  const e1 = await fails(t, real.connect((s) => calls.push(s), "N3"));
  assert.match(e1.message, /ADB should be on now/);
  assert.equal(seen.route, "N3");
  assert.equal(g.usb.picked, 1);
  await fails(t, real.connect());
  assert.equal(seen.route, "G3");
  assert.ok(calls.includes("sending the ADB enable…"));
});

// ---- state(): install readiness is per model. G3 is made permissive via devmem; the N3 runs a
// RAM-daemon trial from /data and is ready as soon as the ADB shell is root (u:r:su:s0). SELinux is
// never toggled on the N3 and nothing is written to /vendor. ----

// A scripted ADB shell: identity, getenforce, id/id -Z, devmem and the install-mode PROBE.
const scripted = (model, enforce, calls, opts = {}) => {
  const context = opts.context ?? (model === "N3" ? "u:r:su:s0\n" : "u:r:shell:s0\n");
  const idOut = opts.idOut ?? "uid=0(root) gid=0(root)\n";
  const devmemSig = opts.devmemSig ?? null;
  const usb = "usb" in opts ? opts.usb : {};   // the service lane handle; undefined means no lane
  const id = model === "N3" ? "e3t_zv300\ne3t_zv300\n29024\n\n" : "e3t_zv902\ne3t_zv902\n38460\n10.00.67.17\n";
  const probe = opts.probe ?? "@@RAVEN_OFF\n@@TG_OFF\n@@USB\nnormal\n\n@@PRELOAD\n@@PROGRAMS\n@@BOOTCMD\n\n@@END";
  return {
    usb,
    sh: async (cmd) => {
      calls.push(cmd);
      const own = opts.sh?.(cmd); if (own !== undefined) return { code: 0, out: own };
      if (cmd.includes("ro.product.name")) return { code: 0, out: id };
      if (cmd.includes("id -Z")) return { code: 0, out: context };
      if (cmd === "id 2>&1") return { code: 0, out: idOut };
      if (cmd.includes("getenforce")) return { code: 0, out: enforce };
      if (cmd.includes("devmem")) return { code: 0, out: devmemSig ?? "0x00000000" };
      if (cmd.includes("@@END")) return { code: 0, out: probe };
      return { code: 0, out: "" };
    },
    close: async () => calls.push("closed"),
  };
};
const stateOf = async (t, model, enforce, opts = {}) => {
  const calls = [];
  t.mock.method(GogglesAdb, "allowed", async () => scripted(model, enforce, calls, opts));
  const g = new RealGoggles({});
  await run(t, g.connect());
  return { st: await run(t, g.state()), calls };
};

test("N3: ready under Enforcing with a root shell alone; no devmem, no setenforce", async t => {
  // A root ADB shell (u:r:su:s0) is the only N3 prerequisite: RAVEN runs as a RAM-daemon trial from
  // /data, never a /vendor install, so SELinux stays Enforcing and the build picker opens.
  const ok = await stateOf(t, "N3", "Enforcing");
  assert.equal(ok.st.model, "N3");
  assert.equal(ok.st.permissive, false, "SELinux is left Enforcing on the N3");
  assert.equal(ok.st.ready, true);
  assert.equal(ok.st.mode.route, "standalone");
  assert.ok(!ok.calls.some((c) => c.includes("devmem")), "no G3 devmem poke on an N3");
  assert.ok(!ok.calls.some((c) => c.includes("setenforce")), "SELinux is never toggled on the N3");

  // not a root shell (ADB on, but not su:s0): not ready, with a reason, still no devmem
  const noRoot = await stateOf(t, "N3", "Enforcing", { context: "u:r:shell:s0\n", idOut: "uid=2000(shell)\n" });
  assert.equal(noRoot.st.ready, false);
  assert.match(noRoot.st.readyReason, /root ADB shell/);
  assert.ok(!noRoot.calls.some((c) => c.includes("devmem")));

  // no USB service lane handle: still ready — the RAM-daemon route needs only the root ADB shell
  const noLane = await stateOf(t, "N3", "Enforcing", { usb: undefined });
  assert.equal(noLane.st.ready, true);
  assert.equal(noLane.st.readyReason, undefined);
});

test("G3: the kernel enforce-word devmem path is still used", async t => {
  const g3 = await stateOf(t, "G3", "Enforcing", { devmemSig: "0x01000100" });
  assert.equal(g3.st.model, "G3");
  assert.ok(g3.calls.some((c) => c.includes("devmem")), "G3 still pokes the enforce word");
});

// ---- the files an inactive tinkerglass leaves on /vendor ----
const tgGoggles = async (t, { left = "@@PARTIAL\n", rmOut = "@@GONE\n", remounts = true, model = "G3" } = {}) => {
  let mount = "ro", files = true;
  const calls = [];
  const probe = () => `@@RAVEN_OFF\n@@TG_OFF\n${files ? left : ""}@@USB\nadb\n\n@@PRELOAD\n@@PROGRAMS\n@@BOOTCMD\n\n@@END`;
  const sh = (cmd) => {
    if (cmd.includes("@@END")) return probe();
    if (cmd.startsWith("mount -o remount,")) { if (remounts) mount = cmd.includes("remount,rw") ? "rw" : "ro"; return ""; }
    if (cmd.includes("/proc/mounts")) return `/dev/block/v /vendor ext4 ${mount},seclabel 0 0\n`;
    if (cmd.startsWith("rm -rf")) { assert.equal(mount, "rw"); if (rmOut.includes("@@GONE")) files = false; return rmOut; }
  };
  t.mock.method(GogglesAdb, "allowed", async () => scripted(model, "Permissive", calls, { sh }));
  const g = new RealGoggles({});
  await run(t, g.connect());
  return { g, calls, rms: () => calls.filter((c) => c.startsWith("rm ")), mount: () => mount };
};

test("G3: tinkerglass leftovers are removed, only from /vendor, and an install is possible after it", async (t) => {
  const x = await tgGoggles(t);
  assert.equal((await run(t, x.g.state())).mode.cleanup, "tinkerglass");
  await run(t, x.g.removeTinkerglass());
  assert.equal(x.rms().length, 1);
  assert.match(x.rms()[0], /^rm -rf \/vendor\/tinkerglass 2>&1;/);
  assert.equal(x.mount(), "ro");
  assert.equal((await run(t, x.g.state())).mode.route, "standalone");
});

test("tinkerglass that became active, an N3 and a read-only /vendor: nothing is removed", async (t) => {
  const active = await tgGoggles(t, { left: "@@PARTIAL\n@@TG_USE\n" });
  await assert.rejects(run(t, active.g.removeTinkerglass()), /still active.*Nothing was removed/);
  assert.equal(active.rms().length, 0);
  const n3 = await tgGoggles(t, { model: "N3" });
  await assert.rejects(run(t, n3.g.removeTinkerglass()), /Nothing was removed/);
  assert.equal(n3.rms().length, 0);
  const ro = await tgGoggles(t, { remounts: false });
  await assert.rejects(run(t, ro.g.removeTinkerglass()), /nothing was removed/);
  assert.equal(ro.rms().length, 0);
});

test("a removal that fails says so and leaves /vendor read-only", async (t) => {
  const x = await tgGoggles(t, { rmOut: "rm: v0.3.0: Device or resource busy\n@@LEFT\n" });
  await assert.rejects(run(t, x.g.removeTinkerglass()), /could not remove all.*busy/);
  assert.equal(x.mount(), "ro");
});
