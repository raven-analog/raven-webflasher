// Builds the flasher offers: listed by our server (/api/builds, from GitHub Releases),
// downloaded through it (/api/bundle/<id>/standalone) and checked here against the listed sha256.
export type Channel = "stable" | "latest" | "test";

export interface Build {
  id: string;            // raven-<modversion>-<git7>
  channel: Channel;
  title: string;
  notes: string;
  date: string;          // ISO
  git: string;
  mod_version: string;   // RAVEN's version
  core: string;          // the runtime the build was made with
  model?: "G3" | "N3";   // the goggles model this package is for; absent on older entries (then G3)
  profile?: string;      // the build profile, e.g. g3_1600 or n3_0900
  firmware: string[];
  /** the standalone package (RAVEN with its own runtime), the one this flasher installs */
  standalone?: { size: number; sha256: string; url: string };
  /** N3 only: how to run the package as a non-persistent RAM-daemon trial from /data/raven/ram
   *  with no /vendor write and no SELinux toggle (raven-analog/raven ram_descriptor). The flasher
   *  stages the `push` prefixes from the package onto `root`, then launches `entry` under the root
   *  ADB shell; it loads the Sparrow2 hook on-device, starts the daemon and draws VIDEO0 itself.
   *  The permanent N3 install is separate (see n3-scripts.ts). */
  ram?: RamDescriptor;
}

export interface RamDescriptor {
  root: string;          // the /data stage root the flasher owns (e.g. /data/raven/ram)
  data_root: string;     // what a full teardown removes (e.g. /data/raven)
  run_root: string;      // the writable run root to create (e.g. /data/raven/run)
  ipc: string;           // the receiver IPC dir (status, canvas) under run_root
  push: string[];        // package path prefixes to stage onto root (e.g. mods/…/, lib/ui/)
  entry: string;         // the binary to launch, relative to root (analog_view)
  daemon: string;        // the receiver daemon, relative to root (rk_analogd)
  fonts: string;         // the UI font dir relative to root, passed as TG_UI_FONTS
  args: string[];        // launch arguments for entry
}

/** A downloaded, checked build. */
export interface Bundle { build: Build; zip: Uint8Array }

const SHA256_RE = /^[0-9a-f]{64}$/;
const CHANNELS = new Set<Channel>(["stable", "latest", "test"]);

function isValidBuild(v: unknown): v is Build {
  if (!v || typeof v !== "object") return false;
  const b = v as Partial<Build>;
  if (typeof b.id !== "string" || !b.id || !CHANNELS.has(b.channel as Channel)) return false;
  if (!b.standalone || typeof b.standalone.url !== "string" || !b.standalone.url) return false;
  if (!Number.isSafeInteger(b.standalone.size) || b.standalone.size <= 0) return false;
  if (!SHA256_RE.test(b.standalone.sha256)) return false;
  return Array.isArray(b.firmware);
}

export async function fetchBuilds(signal?: AbortSignal): Promise<Build[]> {
  const timeout = AbortSignal.timeout(15_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const r = await fetch("/api/builds", { signal: combined });
  if (!r.ok) throw new Error(`build list: HTTP ${r.status}`);
  const j = await r.json();
  if (j.schema !== 1 || !Array.isArray(j.builds)) throw new Error("build list: unknown format");
  const builds = (j.builds as unknown[]).filter(isValidBuild);
  if (builds.length !== j.builds.length) throw new Error("build list: malformed build entry");
  return builds;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Download a build's standalone package, checked against its declared size and sha256. */
export async function loadBuild(b: Build, progress: (done: number, total: number) => void, signal?: AbortSignal): Promise<Bundle> {
  const pkg = b.standalone;
  if (!pkg || !pkg.url || !Number.isSafeInteger(pkg.size) || pkg.size <= 0 || !SHA256_RE.test(pkg.sha256))
    throw new Error(`${b.title} has no valid standalone package`);
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(signal?.reason ?? new Error("download cancelled"));
  signal?.addEventListener("abort", onAbort, { once: true });
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const resetStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => ctrl.abort(new Error(`download ${b.id}: stalled`)), 30_000);
  };
  try {
    resetStall();
    const r = await fetch(pkg.url, { signal: ctrl.signal });
    if (!r.ok || !r.body) throw new Error(`download ${b.id}: HTTP ${r.status}`);
    const total = Number(r.headers.get("content-length")) || pkg.size;
    const reader = r.body.getReader();
    const parts: Uint8Array[] = [];
    let done = 0;
    for (;;) {
      resetStall();
      const { done: end, value } = await reader.read();
      if (end) break;
      done += value.length;
      if (done > pkg.size) {
        await reader.cancel().catch(() => {});
        throw new Error(`download ${b.id}: size ${done} exceeds expected ${pkg.size}`);
      }
      parts.push(value);
      progress(done, total);
    }
    if (done !== pkg.size) throw new Error(`download ${b.id}: size ${done} does not match expected ${pkg.size}`);
    const zip = new Uint8Array(done);
    let o = 0;
    for (const p of parts) { zip.set(p, o); o += p.length; }
    const sum = await sha256Hex(zip);
    if (sum !== pkg.sha256) throw new Error(`download ${b.id}: sha256 ${sum.slice(0, 12)}… does not match the list (${pkg.sha256.slice(0, 12)}…)`);
    return { build: b, zip };
  } finally {
    clearTimeout(stallTimer);
    signal?.removeEventListener("abort", onAbort);
  }
}
