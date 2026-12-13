// Turn on the goggles' ADB over their USB service lane (DUML), from the browser.
// After the enable the goggles re-enumerate with an ADB interface.
// Two routes, one per model, and the lane's own answers to the handshake say which model it is
// before ADB is on: the G3 takes a service command, the N3 (firmware 01.00.0900 only) its
// stock log export (duml.ts).
import { blackboxPlan, enablePlan, parseAll, type Parsed } from "./duml.ts";
import { identifyLane, models, type Route } from "./models.ts";

export const DJI_VID = 0x2ca3;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

/** One read from the lane within `ms`: its frames (bad CRCs skipped), none when it stayed quiet. */
async function read(d: USBDevice, ep: number, ms: number): Promise<Parsed[]> {
  const r = await Promise.race([d.transferIn(ep, 4096), sleep(ms).then(() => null)]);
  return r && r.status === "ok" && r.data ? parseAll(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength)) : [];
}

/** Everything the lane says within `ms`. */
async function listen(d: USBDevice, ep: number, ms: number): Promise<Parsed[]> {
  const end = Date.now() + ms, seen: Parsed[] = [];
  for (let left = ms; left > 0; left = end - Date.now()) {
    const got = await read(d, ep, left);
    if (!got.length) break;
    seen.push(...got);
  }
  return seen;
}

/** The first answer to a command within `ms`: its payload. */
async function answer(d: USBDevice, ep: number, ms: number, cmdset: number, cmd: number): Promise<Uint8Array | undefined> {
  const end = Date.now() + ms;
  for (let left = ms; left > 0; left = end - Date.now())
    for (const f of await read(d, ep, left)) if (f.cmdset === cmdset && f.cmd === cmd) return f.payload;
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

/** The N3 route: ask the stock log export, then have it switch ADB on. */
async function n3(d: USBDevice, lane: Lane, out: (f: Uint8Array) => Promise<unknown>, firmware: string | null, log: (s: string) => void) {
  const only = `The flasher can turn ADB on a Goggles N3 on firmware ${models.N3.firmware} only.`;
  if (firmware && firmware !== models.N3.firmware) throw new Error(`Firmware ${firmware}: ${only}`);
  const plan = blackboxPlan();
  await out(plan.probe).catch(() => { /* gone: the wait for the enable reports it */ });
  const probe = (await answer(d, lane.in, 1500, 0x19, 0x31).catch(() => undefined))?.[0];
  if (probe === undefined) throw new Error(`The goggles' log export did not answer. Restart the goggles and try again. ${only}`);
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
    const win = /Windows/i.test(navigator.userAgent);
    throw new Error(`ADB is off and the flasher could not turn it on: the goggles' service interface did not open (${e instanceof Error ? e.message : e}). ` + (win
      ? `Zadig is not set correctly: on Windows this interface must use the WinUSB driver (DJI Assistant or earlier Zadig use leave libusb-win32 on it). In Zadig choose Options → List All Devices, pick "BULK Interface (Interface 4)" (USB ID 2CA3 0020 04), select WinUSB and click Replace Driver. Then unplug the goggles, plug them in and connect again.`
      : `Close DJI Assistant and other programs using the goggles, then try again.`));
  }
  let off = () => {};
  const gone = new Promise<void>((res) => {
    const h = (ev: USBConnectionEvent) => { if (ev.device === d) { off(); res(); } };
    off = () => usb.removeEventListener("disconnect", h);
    usb.addEventListener("disconnect", h);
  });
  const out = (f: Uint8Array) => d.transferOut(lane.out, f as BufferSource);
  try {
    const plan = enablePlan(), seen: Parsed[] = [];
    log("talking to the goggles…");
    try {
      for (const f of plan.handshake) {
        await out(f);
        const got = await listen(d, lane.in, 80);
        seen.push(...got);
        for (const a of got) if (a.cmdset === 0 && a.cmd === 1 && a.payload.length > 4) log(`goggles answered (module ${a.sender.toString(16)})`);
      }
    } catch { /* the goggles may drop off the bus mid-transfer */ }
    const reported = identifyLane(seen);
    const model = o.route === "G3" || o.route === "N3" ? o.route : reported.model;
    if (model === "Unknown") throw new Error("The goggles did not say whether they are a Goggles 3 or a Goggles N3. Pick the model on the flasher page and try again.");
    if (reported.model !== "Unknown" && reported.model !== model) log(`the goggles report ${models[reported.model].name}; ${model} was picked`);
    log(models[model].name + (reported.firmware ? `, firmware ${reported.firmware}` : ""));
    if (model === "N3") await n3(d, lane, out, reported.firmware, log);
    else {
      // as recorded from a working enable: the command, then a moment of listening
      log("sending the ADB enable…");
      try { await out(plan.enable); await listen(d, lane.in, 250); }
      catch { /* the goggles may drop off the bus mid-transfer: the enable taking effect */ }
    }
    if (!(await Promise.race([gone.then(() => true), sleep(8000).then(() => false)]))) {
      const reply = model === "N3" ? await answer(d, lane.in, 300, 0x19, 0x31).catch(() => undefined) : undefined;
      const why = model === "N3" && reply?.length ? ` (log export answer ${[...reply].map(hex).join(" ")}; later N3 firmware refuses it)`
        : model === "G3" && reported.model === "N3" ? ". They are a Goggles N3, and installing is for the G3: use Detect goggles"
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
