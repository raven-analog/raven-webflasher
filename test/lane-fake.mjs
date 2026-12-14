// A scripted fake of the goggles' USB service lane, for tests that have no goggles.
// Reply shapes are recorded ones: OpenDJI tools/duml/tests (N3, 26/11 transcript) and the G3
// 1600 update capture (wiekstras/DJIGoggles3Analog, docs/24).
import { pack, parseAll } from "../src/lib/duml.ts";

const enc = new TextEncoder();
const bytes = (data) => new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength);

/** 00/01 answer: [status][len][name, NUL-padded to 18][extra bytes]. */
const version = (name) => Uint8Array.of(0, 0x12, ...enc.encode(name.padEnd(18, "\0")), 0, 0, 0xe8, 3, 0, 1, 1, 0, 0, 0xc0, 0);

/** fakeGoggles({ adb, name, firmware, xmlId, onEnable }):
 *  adb        the ADB interface is on the bus;
 *  name       what the modules answer to 00/01 ("zv300 gl Ver.A", "zv902 gl Ver.04");
 *  firmware   what the upgrade module's document says, null for a document without it;
 *  onEnable   (frame, reply, drop) for every frame after the handshake: reply(payload) answers
 *             on the lane, drop() is the goggles leaving the bus (the enable taking effect).
 * wire: every frame sent, as bytes; sent: parsed. handlers: the USB event listeners still registered. */
export function fakeGoggles({ adb = false, name = "zv300 gl Ver.A", firmware = "01.00.0900", xmlId = name.slice(0, 5), onEnable } = {}) {
  const xml = firmware === null ? "" : `<device id="${xmlId}"><firmware formal="${firmware}"/></device>`;
  const doc = enc.encode("IM*H" + "\0".repeat(1000) + `<?xml version="1.0" encoding="utf-8"?>\n<dji>\n${xml}\n</dji>\n`);
  const ep = (endpointNumber, direction) => ({ endpointNumber, direction, type: "bulk", packetSize: 512 });
  // as WebUSB shows an interface once a configuration is selected: its alternates, and the current one
  const iface = (interfaceNumber, subclass, endpoints) => {
    const a = { alternateSetting: 0, interfaceClass: 0xff, interfaceSubclass: subclass, interfaceProtocol: 1, endpoints };
    return { interfaceNumber, alternates: [a], alternate: a };
  };
  const interfaces = [iface(4, 0x43, [ep(4, "out"), ep(5, "in")])];
  if (adb) interfaces.push(iface(2, 0x42, [ep(1, "out"), ep(2, "in")]));

  const wire = [], sent = [], inbox = [], waiting = [], handlers = new Set();
  const usb = {
    picked: 0,
    async requestDevice() { usb.picked++; return d; },
    async getDevices() { return []; },
    addEventListener(type, h) { handlers.add(h); },
    removeEventListener(type, h) { handlers.delete(h); },
  };
  const d = {
    vendorId: 0x2ca3, productName: "fake", serialNumber: "FAKE",
    configurations: [{ configurationValue: 1, interfaces }], configuration: null, closed: 0, opened: false,
    async open() { d.opened = true; },
    async close() { d.closed++; d.opened = false; },
    async selectConfiguration(n) { d.configuration = d.configurations.find((c) => c.configurationValue === n); },
    async claimInterface(n) { d.configuration.interfaces.find((i) => i.interfaceNumber === n).claimed = true; },
    async releaseInterface(n) { d.configuration.interfaces.find((i) => i.interfaceNumber === n).claimed = false; },
    async transferOut(_, data) {
      const raw = bytes(data), f = parseAll(raw)[0];
      wire.push(raw); sent.push(f);
      answer(f);
      return {};
    },
    // WebUSB hands each bulk-IN transfer its data in the order the transfers were
    // issued: a transfer submitted while the lane is quiet stays in flight and takes
    // the next bytes the device sends. Model that FIFO, so a caller that abandons a
    // timed-out read (without cancelling its transfer) is seen to swallow the reply
    // meant for the next read.
    transferIn() {
      return new Promise((res, rej) => { waiting.push({ res, rej }); deliver(); });
    },
  };
  function deliver() {
    while (inbox.length && waiting.length) waiting.shift().res({ status: "ok", data: inbox.shift() });
  }
  function answer(f) {
    const reply = (payload) => { inbox.push(pack({ sender: f.receiver, receiver: f.sender, seq: f.seq, flags: 0xc0, cmdset: f.cmdset, cmd: f.cmd, payload })); deliver(); };
    const i = f.payload[2];
    if (f.cmdset === 0 && f.cmd === 0x01) reply(version(name));
    else if (f.cmdset === 0 && f.cmd === 0x51) reply(Uint8Array.of(0, 0x12, ...enc.encode("SERIALEXAMPLE01")));
    else if (f.cmdset === 0 && f.cmd === 0x32) reply(Uint8Array.of(0, 3));
    else if (f.cmdset === 0 && f.cmd === 0x4f) {
      // served head-first: request i carries document bytes [i*256, (i+1)*256), this far from its end
      const data = doc.subarray(i * 256, (i + 1) * 256), offset = doc.length - (i + 1) * 256;
      reply(data.length ? Uint8Array.of(0, data.length, 0, 0, 0, offset & 255, (offset >> 8) & 255, 0, 0, ...data) : new Uint8Array(9));
    } else onEnable?.(f, reply, drop);
  }
  function drop() {
    for (const w of waiting.splice(0)) w.rej(new Error("NetworkError: device disconnected"));
    for (const h of [...handlers]) h({ device: d });
  }
  return { d, usb, wire, sent, handlers, drop };
}

/** The client string of a log export frame (19/31: 01 02 00 <len> <string> 00). */
export const clientString = (f) => new TextDecoder().decode(f.payload.slice(4, 4 + f.payload[3]));

/** An N3 whose stock log export answers the probe (`probe`), then does `enable(frame, reply, drop)`:
 *  by default the enable takes effect and the goggles leave the bus. */
export const n3Goggles = (extra = {}, probe = Uint8Array.of(0xe8), enable = (f, reply, drop) => drop()) =>
  fakeGoggles({ onEnable: (f, reply, drop) => clientString(f) === "foo" ? reply(probe) : enable(f, reply, drop), ...extra });

const clocked = new WeakSet();   // the mocked clock starts once per test

/** Run p with the clock in our hands: timers only fire when ticked, so waits cost nothing.
 *  Resolves to { kind: "ok" | "err", value }. */
export async function fastForward(t, p) {
  if (!clocked.has(t)) { t.mock.timers.enable({ apis: ["setTimeout", "Date"] }); clocked.add(t); }
  let result = null;
  const settle = (kind, value) => { result ??= { kind, value }; };
  p.then((v) => settle("ok", v), (e) => settle("err", e));
  for (let ticks = 0; !result; ticks++) {
    if (ticks > 5000) throw new Error("stuck: nothing settled under the mocked clock");
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(50);
  }
  return result;
}

/** p's value; its error is thrown. */
export async function run(t, p) {
  const r = await fastForward(t, p);
  if (r.kind === "err") throw r.value;
  return r.value;
}

/** The error p rejects with. */
export async function fails(t, p) {
  const r = await fastForward(t, p);
  if (r.kind !== "err") throw new Error(`settled with ${JSON.stringify(r.value)} instead of failing`);
  return r.value;
}
