import type { Build } from "./builds.ts";

// Single toggle to temporarily hide Goggles N3 from the website and flasher UI.
// Set to true to re-enable N3 everywhere (all N3 detection, ADB enable, and install code stays intact).
export const ENABLE_N3 = false;

// Raven profiles g3_1600 and n3_0900 (raven-analog/raven#24).
export const models = {
  G3: { name: "DJI Goggles 3", stage: "Beta", firmware: "01.00.1600", product: "e3t_zv902", incremental: "38460" },
  N3: { name: "DJI Goggles N3", stage: "Early Alpha", firmware: "01.00.0900", product: "e3t_zv300", incremental: "29024" },
} as const;

export interface Identity {
  model: keyof typeof models | "Unknown";
  firmware: string;
  firmwareOk: boolean;
}

// One read-only query after connection. USB IDs alone do not identify a model.
export const IDENTITY_QUERY = [
  "ro.product.name", "ro.product.device", "ro.build.version.incremental", "ro.dji.build.version",
].map(key => "getprop " + key).join("; ");

export function identify(output: string): Identity {
  const values = output.replaceAll("\r", "").replace(/\n$/, "").split("\n").map(v => v.trim());
  const [name, device, incremental, build] = values;
  const products = [name, device];
  const g3 = products.includes(models.G3.product);
  const n3 = products.includes(models.N3.product);
  if (values.length !== 4 || g3 === n3) return { model: "Unknown", firmware: "Unknown", firmwareOk: false };
  const model = g3 ? "G3" : "N3";
  const profile = models[model];
  const firmwareOk = incremental === profile.incremental && (!g3 || build === "10.00.67.17");
  return { model, firmwareOk, firmware: firmwareOk ? profile.firmware : incremental ? "Build " + incremental : "Unknown" };
}

/** Which route turns ADB on: the model the USB service lane reports, or the page's choice. */
export type Route = "auto" | keyof typeof models;

/** What the USB service lane reports while ADB is still off. */
export interface LaneIdentity { model: Identity["model"]; firmware: string | null }

const latin1 = new TextDecoder("latin1"), utf8 = new TextDecoder();
const product = (m: keyof typeof models) => models[m].product.split("_").pop()!.toLowerCase();

/** The model and firmware in the answers to the service lane handshake (duml.ts parses them):
 *  each module's version name (00/01: "zv300 gl Ver.A"), what the goggles push about itself
 *  (00/82: "ZV300") and the firmware document the upgrade module serves in chunks (00/4f, each
 *  `[status][size LE][offset LE][data]`: `<device id="zv300"><firmware formal="01.00.0900"/>`).
 *  Both models answer the same handshake, so this tells them apart before ADB is on. */
export function identifyLane(frames: readonly { cmdset: number; cmd: number; payload: Uint8Array }[]): LaneIdentity {
  let model: Identity["model"] = "Unknown", firmware: string | null = null, conflict = false;
  for (const f of frames) {
    if (f.cmdset !== 0) continue;
    const p = f.payload;
    let text = "";
    if (f.cmd === 0x01 || f.cmd === 0x82) text = latin1.decode(p);
    else if (f.cmd === 0x4f && p[0] === 0 && p.length >= 9) {
      const size = p[1] | (p[2] << 8) | (p[3] << 16) | (p[4] << 24);
      text = utf8.decode(p.subarray(9, 9 + size));
    } else continue;
    const code = /zv(902|300)/i.exec(text)?.[0].toLowerCase();
    const m = code === product("G3") ? "G3" : code === product("N3") ? "N3" : null;
    if (m) { if (model === "Unknown") model = m; else if (model !== m) conflict = true; }
    firmware ??= /<firmware\s+formal="([^"]+)"/.exec(text)?.[1] ?? null;
  }
  return { model: conflict ? "Unknown" : model, firmware };
}

// The flasher offers one installable package per model: g3_1600 for the G3, n3_0900 for the N3.
// A build's `model` says which goggles it is for; older entries without it are G3.
export function compatible(device: Identity, build: Build): boolean {
  const model = build.model ?? "G3";
  return device.model === model && device.firmwareOk && device.firmware === models[model].firmware &&
    !!build.standalone && Array.isArray(build.firmware) && build.firmware.includes(device.firmware);
}
