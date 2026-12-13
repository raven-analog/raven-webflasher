import type { Build } from "./builds.ts";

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

// N3 bench testing currently uses a separate RAM session. The standalone
// packages in the flasher are for G3, even when test builds are visible.
export function compatible(device: Identity, build: Build): boolean {
  return device.model === "G3" && device.firmwareOk && device.firmware === models.G3.firmware &&
    !!build.standalone && Array.isArray(build.firmware) && build.firmware.includes(device.firmware);
}
