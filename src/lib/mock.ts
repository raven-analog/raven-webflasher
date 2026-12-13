// Canned builds for ?mock (design work without goggles or server).
import type { Build, Bundle } from "./builds.ts";

const day = (d: number) => new Date(Date.now() - d * 864e5).toISOString();
const b = (id: string, channel: Build["channel"], title: string, notes: string, d: number, mod: string,
          model: "G3" | "N3" = "G3"): Build => ({
  id, channel, title, notes, date: day(d), git: id.slice(-7), mod_version: mod, core: `raven-runtime ${mod}`,
  model, profile: model === "N3" ? "n3_0900" : "g3_1600",
  firmware: [model === "N3" ? "01.00.0900" : "01.00.1600"], standalone: { size: 370_000, sha256: "0".repeat(64), url: "" },
});

export const mockBuilds: Build[] = [
  b("raven-0.3.0-71d6662", "stable", "RAVEN 0.3.0", "Fast gain in the hook, search hold on\nRAVEN menu, top bar, scan screen\n20 MHz Classic", 0.3, "0.3.0"),
  b("raven-0.3.1-9d3f3fc", "latest", "main · 9d3f3fc", "Try-out shell with the RAVEN UI\nNot flown yet", 0.1, "0.3.1-9d3f3fc"),
  b("raven-0.3.1-quadfus", "test", "QuadFusion on AP", "Four-antenna fusion on the AP\nTest build: may fall back to Classic", 0.15, "0.3.1-quadfus"),
  b("raven-0.2.9-05a6ddb", "stable", "RAVEN 0.2.9", "Colour: ACC, burst-phase killer\nS2 reset fixed\nGain control", 1.2, "0.2.9"),
  b("raven-0.3.0-n3a1b2c3", "stable", "RAVEN 0.3.0 · N3", "N3 bring-up receiver (2-chain CP fusion)\nMay not show a picture yet", 0.3, "0.3.0", "N3"),
];

export async function mockLoad(build: Build, progress: (d: number, t: number) => void): Promise<Bundle> {
  const size = build.standalone?.size ?? 1;
  for (let i = 0; i <= 10; i++) { progress(i * size / 10, size); await new Promise((r) => setTimeout(r, 40)); }
  return { build, zip: new Uint8Array() };
}
