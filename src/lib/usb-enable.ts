// Turn on the goggles' ADB over their USB service lane (DUML), from the browser.
// After the enable the goggles re-enumerate with an ADB interface.
// Two routes, one per model, and the lane's own answers to the handshake say which model it is
// before ADB is on: the G3 takes a service command, the N3 (firmware 01.00.0900 only) its
// stock log export (duml.ts).
import { blackboxCommand, blackboxPlan, enableCandidates, enablePlan, parseAll, type Parsed } from "./duml.ts";
import { identifyLane, models, type Route } from "./models.ts";

export const DJI_VID = 0x2ca3;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const onWindows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent ?? "");

// Windows: the goggles' service interface must be on the WinUSB driver (DJI Assistant or an earlier
// Zadig use can leave libusb-win32 on it, which Chrome/Edge cannot open). The literal "Interface 4"
// is what makes the flasher page show the Zadig link next to the error.
const ZADIG = `On Windows the goggles' service interface must use the WinUSB driver (DJI Assistant or an earlier Zadig use can leave libusb-win32 on it): in Zadig (zadig.akeo.ie) choose Options → List All Devices, pick "BULK Interface (Interface 4)" (USB ID 2CA3 0020 04), select WinUSB and click Replace Driver, then unplug the goggles, plug them in and connect again.`;

// Anything else that holds the goggles' USB keeps the flasher from talking to them.
const OTHER_PROGRAMS = "Also check that nothing else is holding the goggles: close DJI Assistant, and stop any running ADB server (run `adb kill-server`, or close Android Studio, scrcpy or another tab with this page).";

interface Lane { iface: number; out: number; in: number }

/** The service lane: a vendor interface with bulk OUT 0x04 and bulk IN 0x85. */
function findLane(d: USBDevice): Lane | null {
  for (const i of d.configuration?.interfaces ?? []) {
    const eps = i.alternate.endpoints;
    const o = eps.find((e) => e.direction === "out" && e.type === "bulk" && e.endpointNumber === 4);
    const n = eps.find((e) => e.direction === "in" && e.type === "bulk" && e.endpointNumber === 5);
    if (o && n) return { iface: i.interfaceNumber, out: 4, in: 5 };
  }
  return null;
}

export const hasAdbInterface = (d: USBDevice) =>
  (d.configuration?.interfaces ?? []).some((i) => i.alternates.some((a) => a.interfaceClass === 0xff && a.interfaceSubclass === 0x42 && a.interfaceProtocol === 1));

type Reader = (ms: number) => Promise<Parsed[]>;

/** A reader over the lane's bulk IN endpoint that keeps a single transfer in flight.
 *  WebUSB cannot cancel an issued IN transfer and hands transfers their bytes in the
 *  order they were issued, so a read that gives up on a timeout must keep its transfer
 *  and reuse it on the next read. The old code started a fresh transfer each time and
 *  let the timed-out one run on; that abandoned transfer then took the next frame the
 *  goggles sent, and the read actually waiting for it saw nothing. On the N3 that ate
 *  the log-export reply to the probe, so an answering goggles looked silent ("the
 *  goggles' log export did not answer"). Holding one transfer keeps every reply with
 *  the read that is waiting for it. */
function laneReader(d: USBDevice, ep: number): Reader {
  let pending: Promise<USBInTransferResult> | null = null;
  return async (ms) => {
    if (!pending) {
      pending = d.transferIn(ep, 4096);
      pending.catch(() => {});   // kept across a timeout: never leave its later rejection unhandled
    }
    const r = await Promise.race([pending, sleep(ms).then(() => null)]);
    if (r === null) return [];   // quiet within `ms`: the same transfer stays in flight for the next read
    pending = null;
    return r.status === "ok" && r.data ? parseAll(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength)) : [];
  };
}

/** Everything the lane says within `ms`. */
async function listen(read: Reader, ms: number): Promise<Parsed[]> {
  const end = Date.now() + ms, seen: Parsed[] = [];
  for (let left = ms; left > 0; left = end - Date.now()) {
    const got = await read(left);
    if (!got.length) break;
    seen.push(...got);
  }
  return seen;
}

/** The first answer to a command within `ms`: its payload. */
async function answer(read: Reader, ms: number, cmdset: number, cmd: number): Promise<Uint8Array | undefined> {
  const end = Date.now() + ms;
  for (let left = ms; left > 0; left = end - Date.now())
    for (const f of await read(left)) if (f.cmdset === cmdset && f.cmd === cmd) return f.payload;
}

const hex = (b: number) => b.toString(16).padStart(2, "0");

export interface EnableOpts {
  /** The goggles the page already holds (ADB off). */
  device: USBDevice;
  /** auto: the model the lane reports (the goggles are left alone when it reports none);
   *  G3 or N3: the page's choice, also when the lane reports the other model. */
  route?: Route;
  usb?: USB;                // another WebUSB (tests)
}

export interface N3ServiceResult {
  reply: number | null;
  error?: string;
}

/** Run one shell command as uid 0 in u:r:dji_services:s0 over the log-export lane of an
 *  already-connected device. ADB and its USB configuration stay untouched; the lane returns only a
 *  status byte for whether the export processed the client string (0xe8 or 0x00 = processed — the
 *  "foo" grep matched nothing, so our command ran), not the command's own exit, so the caller
 *  verifies the effect over ADB. This is the write side of the N3 two-domain install (vendor.ts):
 *  the /vendor writes su:s0 is denied run here. */
export async function runN3ServiceCommand(device: USBDevice, command: string): Promise<N3ServiceResult> {
  await device.open();
  if (!device.configuration) await device.selectConfiguration(1);
  const lane = findLane(device);
  if (!lane) return { reply: null, error: "The N3 service interface is not present while ADB is on." };
  try {
    await device.claimInterface(lane.iface);
  } catch (e) {
    return { reply: null, error: `The N3 service interface could not be opened (${e instanceof Error ? e.message : e}).` };
  }
  try {
    const read = laneReader(device, lane.in);
    await device.transferOut(lane.out, blackboxCommand(command) as BufferSource);
    const reply = (await answer(read, 1500, 0x19, 0x31).catch(() => undefined))?.[0];
    if (reply === undefined) return { reply: null, error: "The N3 service command did not answer." };
    if (reply === 0xd7) return { reply, error: "The N3 log export is busy." };
    // 0xe8 and 0x00 both mean the export processed the request (same as the ADB-enable probe in
    // n3() above); anything else is a genuine refusal.
    if (reply !== 0xe8 && reply !== 0x00) return { reply, error: `The N3 service command was refused (answer ${hex(reply)}).` };
    return { reply };
  } catch (e) {
    return { reply: null, error: e instanceof Error ? e.message : String(e) };
  } finally {
    await device.releaseInterface(lane.iface).catch(() => {});
  }
}

/** The N3 route: ask the stock log export, then have it switch ADB on. */
async function n3(read: Reader, out: (f: Uint8Array) => Promise<unknown>, firmware: string | null, log: (s: string) => void) {
  const only = `The flasher can turn ADB on a Goggles N3 on firmware ${models.N3.firmware} only.`;
  if (firmware && firmware !== models.N3.firmware) throw new Error(`Firmware ${firmware}: ${only}`);
  const plan = blackboxPlan();
  await out(plan.probe).catch(() => { /* gone: the wait for the enable reports it */ });
  const probe = (await answer(read, 1500, 0x19, 0x31).catch(() => undefined))?.[0];
  if (probe === undefined) throw new Error(`The goggles' log export did not answer. Restart the goggles and try again. ` + (onWindows ? ZADIG + " " : "") + OTHER_PROGRAMS + ` ${only}`);
  if (probe === 0xd7) throw new Error("The goggles' log export is busy. Wait a moment, then try again.");
  if (probe !== 0xe8 && probe !== 0x00) throw new Error(`The goggles' log export refused the request (answer ${hex(probe)}). ${only}`);
  log("sending the ADB enable…");
  await out(plan.enable).catch(() => { /* the goggles may drop off the bus: the enable taking effect */ });
}

/** Returns "already" when ADB is on, "enabled" when the goggles went away to come back with ADB. */
export async function enableAdb(log: (s: string) => void, o: EnableOpts): Promise<"already" | "enabled"> {
  const usb = o.usb ?? navigator.usb;
  if (!usb) throw new Error("WebUSB is not available in this browser (use Chrome or Edge)");
  const d = o.device;
  await d.open();
  if (!d.configuration) await d.selectConfiguration(1);
  if (hasAdbInterface(d)) { await d.close().catch(() => {}); log("ADB is already on"); return "already"; }
  const lane = findLane(d);
  if (!lane) { await d.close().catch(() => {}); throw new Error("The goggles' service interface was not found: power them on fully, then try again."); }
  try { await d.claimInterface(lane.iface); } catch (e) {
    await d.close().catch(() => {});
    throw new Error(`ADB is off and the flasher could not turn it on: the goggles' service interface did not open (${e instanceof Error ? e.message : e}). ` + (onWindows ? ZADIG + " " : "") + OTHER_PROGRAMS);
  }
  let off = () => {};
  const gone = new Promise<void>((res) => {
    const h = (ev: USBConnectionEvent) => { if (ev.device === d) { off(); res(); } };
    off = () => usb.removeEventListener("disconnect", h);
    usb.addEventListener("disconnect", h);
  });
  const out = (f: Uint8Array) => d.transferOut(lane.out, f as BufferSource);
  const read = laneReader(d, lane.in);
  try {
    const plan = enablePlan(), seen: Parsed[] = [];
    log("talking to the goggles…");
    try {
      for (const f of plan.handshake) {
        await out(f);
        const got = await listen(read, 80);
        seen.push(...got);
        for (const a of got) if (a.cmdset === 0 && a.cmd === 1 && a.payload.length > 4) log(`goggles answered (module ${a.sender.toString(16)})`);
      }
    } catch { /* the goggles may drop off the bus mid-transfer */ }
    const reported = identifyLane(seen);
    const model = o.route === "G3" || o.route === "N3" ? o.route : reported.model;
    if (model === "Unknown") throw new Error("The goggles did not say whether they are a Goggles 3 or a Goggles N3. Restart the goggles and connect again.");
    if (reported.model !== "Unknown" && reported.model !== model) log(`the goggles report ${models[reported.model].name}; ${model} was picked`);
    log(models[model].name + (reported.firmware ? `, firmware ${reported.firmware}` : ""));
    if (model === "N3") await n3(read, out, reported.firmware, log);
    else {
      // The service enable id is not statically isolable: it moves between builds and between
      // boots (0x64 on a G3 running 01.00.1600, 0x65 on another unit on 32055). Sweep the ids
      // toolya sweeps, recorded id first, and let the USB disconnect be the success signal.
      const started = Date.now();
      for (const { cmd, frame } of enableCandidates()) {
        if (Date.now() - started > 6000) break;
        log(`sending the ADB enable (cmd 0x${hex(cmd)})…`);
        try { await out(frame); await listen(read, 250); }
        catch { break; }   // the goggles may drop off the bus mid-transfer: the enable taking effect
        if (await Promise.race([gone.then(() => true), sleep(200).then(() => false)])) break;
      }
    }
    if (!(await Promise.race([gone.then(() => true), sleep(8000).then(() => false)]))) {
      const reply = model === "N3" ? await answer(read, 300, 0x19, 0x31).catch(() => undefined) : undefined;
      const why = model === "N3" && reply?.length ? ` (log export answer ${[...reply].map(hex).join(" ")}; later N3 firmware refuses it)`
        : model === "G3" && reported.model === "N3" ? ". They are a Goggles N3, not a Goggles 3"
        : "";
      throw new Error(`The goggles did not restart their USB${why}. Restart the goggles and try again.`);
    }
    log("goggles restarting their USB with ADB…");
    return "enabled";
  } finally {
    // the goggles drop off the bus on success; the listener must not outlive this attempt
    off();
    await d.close().catch(() => {});
  }
}
