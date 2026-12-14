// The two routes that turn ADB on, against a scripted fake of the USB service lane.
import { test } from "node:test";
import assert from "node:assert/strict";
import { enableAdb, runN3ServiceCommand } from "../src/lib/usb-enable.ts";
import { blackboxCommand, blackboxPlan, enablePlan } from "../src/lib/duml.ts";
import { clientString, fakeGoggles, fails, n3Goggles, run } from "./lane-fake.mjs";

const HANDSHAKE = enablePlan().handshake.length;
const MODULES = [0x1f, 0x5c, 0x9c, 0x9c, ...Array(24).fill(0xbc)];   // who the handshake talks to
// The enable no longer runs setenforce (SELinux stays Enforcing; the N3 installs two-domain).
const N3_ENABLE = "foo;setprop service.adb.root 1;setprop sys.usb.config none;sleep 1;setprop sys.usb.config rndis,mass_storage,bulk,acm,adb";
const G3 = { name: "zv902 gl Ver.04", firmware: "01.00.1600" };
const enable = (g, route, log = () => {}) => enableAdb(log, { device: g.d, usb: g.usb, route });

test("ADB already on: nothing is sent", async t => {
  const g = fakeGoggles({ adb: true }), log = [];
  assert.equal(await run(t, enable(g, "auto", (s) => log.push(s))), "already");
  assert.equal(g.wire.length, 0);
  assert.ok(log.includes("ADB is already on"));
});

test("existing N3 ADB runs a command in dji_services over the service lane only", async t => {
  const g = fakeGoggles({ adb: true, onEnable: (f, reply) => reply(Uint8Array.of(0x00)) });
  await g.d.open();
  await g.d.selectConfiguration(1);
  assert.deepEqual(await run(t, runN3ServiceCommand(g.d, "mount -o remount,rw /vendor")), { reply: 0x00 });
  assert.equal(g.wire.length, 1);
  assert.deepEqual([...g.wire[0]], [...blackboxCommand("mount -o remount,rw /vendor")]);
  assert.equal(clientString(g.sent[0]), "foo;mount -o remount,rw /vendor");
  assert.equal(g.sent[0].seq, 0xe002);
  assert.equal(g.d.configuration.interfaces.find(i => i.interfaceNumber === 4).claimed, false);
  assert.equal(g.d.closed, 0, "the active ADB USB device stays open");
  assert.ok(!clientString(g.sent[0]).includes("sys.usb.config"), "USB configuration is untouched");
  assert.ok(!clientString(g.sent[0]).includes("setenforce"), "SELinux is not toggled");
});

test("N3 service command treats a processed reply (0xe8 or 0x00) as success", async t => {
  // 0xe8 is what the real N3 log export returns once it has run the client string and the "foo"
  // grep matched nothing (same code the ADB-enable probe accepts); 0x00 is the other processed code.
  for (const reply of [0xe8, 0x00]) {
    const g = fakeGoggles({ adb: true, onEnable: (f, answer) => answer(Uint8Array.of(reply)) });
    const result = await run(t, runN3ServiceCommand(g.d, "true"));
    assert.deepEqual(result, { reply });
    assert.equal(result.error, undefined);
  }
});

test("N3 service command reports missing, busy and refused routes", async t => {
  const missing = fakeGoggles({ adb: true });
  missing.d.configurations[0].interfaces = missing.d.configurations[0].interfaces.filter(i => i.interfaceNumber !== 4);
  assert.match((await runN3ServiceCommand(missing.d, "true")).error, /service interface is not present/);

  for (const [reply, message] of [[0xd7, /busy/], [0xe0, /refused \(answer e0\)/]]) {
    const g = fakeGoggles({ adb: true, onEnable: (f, answer) => answer(Uint8Array.of(reply)) });
    const result = await run(t, runN3ServiceCommand(g.d, "true"));
    assert.equal(result.reply, reply);
    assert.match(result.error, message);
    assert.equal(g.d.configuration.interfaces.find(i => i.interfaceNumber === 4).claimed, false);
  }
});

test("N3 on 01.00.0900: the lane names it, the export is asked first, then the enable drops the bus", async t => {
  const g = n3Goggles(), log = [];
  assert.equal(await run(t, enable(g, undefined, (s) => log.push(s))), "enabled");
  const bb = blackboxPlan();
  assert.equal(g.wire.length, HANDSHAKE + 2);
  assert.deepEqual([...g.wire[HANDSHAKE]], [...bb.probe]);
  assert.deepEqual([...g.wire[HANDSHAKE + 1]], [...bb.enable]);
  assert.deepEqual(g.sent.slice(HANDSHAKE).map(clientString), ["foo", N3_ENABLE]);
  assert.deepEqual(g.sent.slice(HANDSHAKE).map(f => [f.sender, f.receiver, f.flags, f.cmdset, f.cmd, f.seq]),
    [[0x0a, 0x5d, 0x40, 0x19, 0x31, 0xe000], [0x0a, 0x5d, 0x40, 0x19, 0x31, 0xe001]]);
  // the same handshake as on the G3, and nothing to the G3's module 0x1b
  assert.deepEqual(g.sent.slice(0, HANDSHAKE).map(f => f.receiver), MODULES);
  assert.ok(!g.sent.some(f => f.receiver === 0x1b));
  assert.ok(log.includes("DJI Goggles N3, firmware 01.00.0900"));
  assert.equal(log.at(-1), "goggles restarting their USB with ADB…");
  assert.ok(g.d.closed >= 1);
  assert.equal(g.handlers.size, 0);
});

test("G3: the lane names it and only the recorded G3 enable is sent", async t => {
  const g = fakeGoggles({ ...G3, onEnable: (f, reply, drop) => drop() }), log = [];
  assert.equal(await run(t, enable(g, undefined, (s) => log.push(s))), "enabled");
  assert.equal(g.wire.length, HANDSHAKE + 1);
  assert.deepEqual([...g.wire[HANDSHAKE]], [...enablePlan().enable]);
  assert.ok(log.includes("DJI Goggles 3, firmware 01.00.1600"));
  assert.equal(g.handlers.size, 0);
});

test("auto with no model in the answers: asks for the model and sends nothing more", async t => {
  for (const g of [fakeGoggles({ name: "PM420 GL", firmware: null }),
                   fakeGoggles({ ...G3, xmlId: "zv300" }),                 // both models named
                   fakeGoggles({ name: "PM420 GL", firmware: "01.00.1000" })]) {
    const e = await fails(t, enable(g));
    assert.match(e.message, /did not say whether they are a Goggles 3 or a Goggles N3.*Restart the goggles/);
    assert.equal(g.wire.length, HANDSHAKE);
    assert.equal(g.d.closed, 1);
    assert.equal(g.handlers.size, 0);
  }
});

test("N3 on another firmware: stops before the log export", async t => {
  for (const firmware of ["01.00.1000", "01.00.1100"]) {
    const g = fakeGoggles({ firmware });
    const e = await fails(t, enable(g));
    assert.match(e.message, /Firmware 01\.00\.1[01]00.*Goggles N3 on firmware 01\.00\.0900 only/);
    assert.equal(g.wire.length, HANDSHAKE);
  }
});

test("the page's choice is sent as picked, the log says what the goggles reported", async t => {
  const n3 = n3Goggles({ ...G3, firmware: null }), log = [];
  assert.equal(await run(t, enable(n3, "N3", (s) => log.push(s))), "enabled");
  assert.deepEqual(n3.sent.slice(HANDSHAKE).map(clientString), ["foo", N3_ENABLE]);
  assert.ok(log.includes("the goggles report DJI Goggles 3; N3 was picked"));

  const g3 = n3Goggles(), log2 = [];
  assert.equal(await run(t, enable(g3, "G3", (s) => log2.push(s))), "enabled");
  assert.deepEqual([...g3.wire[HANDSHAKE]], [...enablePlan().enable]);
  assert.equal(g3.wire.length, HANDSHAKE + 1);
  assert.ok(log2.includes("the goggles report DJI Goggles N3; G3 was picked"));
});

test("no answer from the log export: nothing is sent after the probe", async t => {
  const silent = fakeGoggles({ onEnable: () => {} }), e1 = await fails(t, enable(silent));
  assert.match(e1.message, /log export did not answer/);
  // points at the common Windows causes: a stale ADB server and the wrong USB driver
  assert.match(e1.message, /adb kill-server/);
  assert.equal(silent.wire.length, HANDSHAKE + 1);

  const empty = n3Goggles({}, new Uint8Array(0)), e2 = await fails(t, enable(empty));
  assert.match(e2.message, /log export did not answer/);

  // the goggles leave the bus on the probe, which is not the enable taking effect
  const gone = fakeGoggles({ onEnable: (f, reply, drop) => drop() }), e3 = await fails(t, enable(gone));
  assert.match(e3.message, /log export did not answer.*01\.00\.0900 only/);
  assert.equal(gone.wire.length, HANDSHAKE + 1);
});

test("the log export answers busy, or refuses: stops with its answer", async t => {
  const busy = n3Goggles({}, Uint8Array.of(0xd7)), e1 = await fails(t, enable(busy));
  assert.match(e1.message, /log export is busy/);
  const refused = n3Goggles({}, Uint8Array.of(0xe0)), e2 = await fails(t, enable(refused));
  assert.match(e2.message, /refused the request \(answer e0\)/);
  assert.equal(busy.wire.length, HANDSHAKE + 1);
  assert.equal(refused.wire.length, HANDSHAKE + 1);
  assert.equal(busy.handlers.size, 0);
});

test("the goggles keep their USB: says so, and lets go of the lane", async t => {
  const g3 = fakeGoggles({ ...G3 }), e1 = await fails(t, enable(g3));
  assert.match(e1.message, /did not restart their USB\. Restart the goggles/);
  assert.equal(g3.d.closed, 1);
  assert.equal(g3.handlers.size, 0);

  // G3 picked, but the goggles said N3
  const n3 = n3Goggles({}, Uint8Array.of(0xe8), () => {}), e2 = await fails(t, enable(n3, "G3"));
  assert.match(e2.message, /They are a Goggles N3, not a Goggles 3/);

  // N3 picked, the export ran the command but returned an error (its answer names the reason)
  const n3err = fakeGoggles({ onEnable: (f, reply) => reply(Uint8Array.of(0xe8)) });
  const e3 = await fails(t, enable(n3err));
  assert.match(e3.message, /did not restart their USB \(log export answer e8; later N3 firmware refuses it\)/);
});

test("no service lane, or no WebUSB: says so without sending", async t => {
  const g = fakeGoggles({ adb: false });
  g.d.configurations[0].interfaces[0].alternates[0].endpoints = [];
  const e1 = await fails(t, enable(g));
  assert.match(e1.message, /service interface was not found/);
  assert.equal(g.wire.length, 0);
  const e2 = await fails(t, enableAdb(() => {}, { device: g.d, usb: null }));
  assert.match(e2.message, /WebUSB is not available/);
});

test("a reply is not lost after a quiet read: the lane reader keeps one transfer in flight", async t => {
  // Regression for the N3 "log export did not answer" on goggles that did answer.
  // The handshake listens after every frame and most stay quiet, so each leaves a
  // read waiting. With a transfer started per read and the timed-out ones abandoned
  // (WebUSB cannot cancel them, and delivers IN transfers in issue order), a stale
  // transfer swallowed the probe's reply and the real N3 looked silent. The reader
  // now holds a single transfer, so the probe reply reaches the read awaiting it.
  const g = n3Goggles(), log = [];
  assert.equal(await run(t, enable(g, undefined, (s) => log.push(s))), "enabled");
  assert.deepEqual(g.sent.slice(HANDSHAKE).map(clientString), ["foo", N3_ENABLE]);
  assert.ok(log.includes("DJI Goggles N3, firmware 01.00.0900"));
  assert.ok(!log.some((s) => /did not answer/.test(s)));
});

test("G3 on another build: the recorded id is tried first, then the sweep finds the real one", async (t) => {
  // The enable id moves between builds and boots (0x64 on 01.00.1600, 0x65 on another unit
  // running 32055). A build that ignores the recorded id must still be enabled.
  const g = fakeGoggles({ ...G3, onEnable: (f, reply, drop) => { if (f.cmd === 0x65) drop(); } }), log = [];
  assert.equal(await run(t, enable(g, undefined, (s) => log.push(s))), "enabled");
  const ids = g.sent.slice(HANDSHAKE).map((f) => f.cmd);
  assert.equal(ids[0], 0x64, "the recorded id costs one frame first");
  assert.equal(ids.at(-1), 0x65, "the sweep stops at the id the build answers");
  assert.deepEqual([...ids].sort((a, b) => a - b), [0x60, 0x61, 0x62, 0x63, 0x64, 0x65],
    "only ids up to the answering one are sent, each once");
  assert.ok(log.some((s) => s.includes("cmd 0x65")), "the console names the id that worked");
  assert.equal(g.handlers.size, 0);
});

test("what the packer sends for the log export is the recorded wire format", () => {
  // the Python reference (OpenDJI tools/duml/duml/frame.py): CRCs bit by bit, byte-exact against toolya's vector
  const ref = (seq, s) => {
    const body = [0x0a, 0x5d, seq & 255, seq >> 8, 0x40, 0x19, 0x31, 1, 2, 0, s.length, ...Buffer.from(s), 0];
    const total = body.length + 6;
    let c8 = 0x77, c16 = 0x3692;
    for (const b of [0x55, total & 255, ((total >> 8) & 3) | 4]) { c8 ^= b; for (let k = 0; k < 8; k++) c8 = c8 & 1 ? (c8 >> 1) ^ 0x8c : c8 >> 1; }
    const head = [0x55, total & 255, ((total >> 8) & 3) | 4, c8 & 255];
    for (const b of [...head, ...body]) { c16 ^= b; for (let k = 0; k < 8; k++) c16 = c16 & 1 ? (c16 >> 1) ^ 0x8408 : c16 >> 1; }
    return [...head, ...body, c16 & 255, c16 >> 8];
  };
  const bb = blackboxPlan();
  assert.deepEqual([...bb.probe], ref(0xe000, "foo"));
  assert.deepEqual([...bb.enable], ref(0xe001, N3_ENABLE));
});
