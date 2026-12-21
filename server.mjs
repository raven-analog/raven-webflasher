// RAVEN Flasher server (Railway): serves the page and passes builds through from GitHub.
//   GET /api/builds        the build list (schema 1), from the GitHub Releases of GITHUB_REPO
//   GET /api/bundle/<id>/standalone   that build's standalone package, from our own origin (GitHub's
//                          downloads send no CORS headers), cached on disk and checked against its sha256
// No accounts, no uploads, nothing stored about visitors. Node >= 22, no dependencies.
//
// Each release carries raven-<...>.json (the build's entry: id, channel, title, notes, date, git,
// mod_version, core, firmware, standalone {size, sha256}) and raven-<...>-standalone.zip (RAVEN with
// its own runtime: what the flasher installs). raven-analog/raven's release.yml attaches both.
// Env: PORT (8080), GITHUB_REPO (raven-analog/raven), GITHUB_TOKEN (optional, raises the rate limit),
//      LOCAL_BUILDS (a folder with builds.json + zips instead of GitHub, for development and tests),
//      CACHE_DIR (.cache).
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile, mkdir, stat, rename, unlink } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join, extname, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const REPO = process.env.GITHUB_REPO ?? "raven-analog/raven";
const TOKEN = process.env.GITHUB_TOKEN ?? "";
const LOCAL = process.env.LOCAL_BUILDS ?? "";
const CACHE = process.env.CACHE_DIR ?? join(here, ".cache");
const DIST = join(here, "dist");
const LIST_TTL_MS = 5 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS ?? 30_000);
const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
const ID_RE = /^raven-[A-Za-z0-9._-]{1,80}$/;
const CHANNELS = new Set(["stable", "latest", "test"]);
const MODELS = new Set(["G3", "N3"]);

const gh = (url, accept = "application/vnd.github+json") =>
  fetch(url, {
    headers: { accept, "user-agent": "raven-flasher", ...(TOKEN ? { authorization: `Bearer ${TOKEN}` } : {}) },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });

/** A build entry from a release's .json asset, checked; null when it doesn't qualify (it needs a
 *  standalone package: that is what the flasher installs). */
export function checkEntry(e, release) {
  if (!e || typeof e !== "object" || !ID_RE.test(e.id ?? "")) return null;
  const sa = e.standalone;
  if (!sa || !/^[0-9a-f]{64}$/.test(sa.sha256 ?? "") || !Number.isSafeInteger(sa.size) || sa.size <= 0 || sa.size > MAX_BUNDLE_BYTES) return null;
  const channel = CHANNELS.has(e.channel) ? e.channel
    : release?.prerelease ? "test" : /^v\d/.test(release?.tag_name ?? "") ? "stable" : "latest";
  const s = (v, n = 200) => String(v ?? "").replace(/[\r\n\0]/g, " ").slice(0, n);
  const notes = String(vOr(e.notes, "")).replace(/\0/g, "").slice(0, 2000);
  // N3 only: the RAM-daemon descriptor, bounded and shape-checked (dropped when incomplete)
  const ram = e.model === "N3" ? checkRam(e.ram, s) : null;
  return {
    id: e.id, channel, title: s(e.title || e.id, 80), notes, date: s(e.date || release?.published_at, 40),
    git: s(e.git, 40), mod_version: s(e.mod_version, 40), core: s(e.core, 40),
    // the goggles model this package is for (G3 or N3); older entries without it are G3
    ...(MODELS.has(e.model) ? { model: e.model } : {}),
    ...(e.profile ? { profile: s(e.profile, 20) } : {}),
    firmware: Array.isArray(e.firmware) ? e.firmware.slice(0, 32).map((f) => s(f, 20)).filter(Boolean) : [],
    standalone: { size: sa.size, sha256: sa.sha256, url: `/api/bundle/${e.id}/standalone` },
    ...(ram ? { ram } : {}),
  };
}

const vOr = (v, d) => (v == null ? d : v);

/** The N3 RAM-daemon descriptor from a release entry, sanitised and bounded; null when any required
 *  field is missing, so the flasher simply treats the build as having no RAM route. */
export function checkRam(r, s = (v, n = 200) => String(v ?? "").slice(0, n)) {
  if (!r || typeof r !== "object") return null;
  const arr = (v) => (Array.isArray(v) ? v.slice(0, 64).map((x) => s(x, 200)) : []);
  const req = ["root", "data_root", "run_root", "ipc", "entry", "daemon", "fonts"];
  if (!req.every((k) => typeof r[k] === "string" && r[k])) return null;
  return {
    root: s(r.root), data_root: s(r.data_root), run_root: s(r.run_root), ipc: s(r.ipc),
    push: arr(r.push), entry: s(r.entry), daemon: s(r.daemon), fonts: s(r.fonts), args: arr(r.args),
  };
}

let listCache = { at: 0, builds: [], assets: new Map() };

// Keep only the last successful release page's immutable manifest assets. A
// replacement gets a new GitHub asset ID. Re-check the release and zip on every refresh.
let manifests = new Map();
const MANIFEST_CONCURRENCY = 4;

async function listFromGitHub() {
  const r = await gh(`https://api.github.com/repos/${REPO}/releases?per_page=50`);
  if (!r.ok) throw new Error(`GitHub releases: HTTP ${r.status}`);
  const entries = [];
  for (const rel of await r.json()) {
    if (rel.draft) continue;
    for (const a of rel.assets ?? []) {
      if (!a.name.startsWith("raven-") || !a.name.endsWith(".json")) continue;
      const pkg = rel.assets.find((z) => z.name === a.name.replace(/\.json$/, "-standalone.zip"));
      if (pkg) entries.push({ rel, a, pkg });
    }
  }

  const next = new Map();
  let cursor = 0;
  async function worker() {
    while (cursor < entries.length) {
      const item = entries[cursor++];
      const { a, rel } = item;
      let raw = manifests.get(a.id);
      if (!raw) {
        const jr = await gh(a.url, "application/octet-stream");
        if (!jr.ok) continue;
        raw = await jr.json().catch(() => null);
      }
      item.build = checkEntry(raw, rel);
      if (item.build && Number.isSafeInteger(a.id)) next.set(a.id, raw);
    }
  }
  // Drain outstanding requests before allowing a retry after a network error.
  const workers = Array.from({ length: Math.min(entries.length, MANIFEST_CONCURRENCY) }, worker);
  const failed = (await Promise.allSettled(workers)).find(r => r.status === "rejected");
  if (failed) throw failed.reason;
  manifests = next;

  // Keep GitHub release order for duplicate IDs, independent of response time.
  const builds = [], assets = new Map();
  for (const { build: e, pkg } of entries) {
    if (!e || assets.has(`${e.id}/standalone`)) continue;
    if (typeof pkg.size === "number" && pkg.size !== e.standalone.size) continue;
    builds.push(e);
    assets.set(`${e.id}/standalone`, { url: pkg.url, size: e.standalone.size, sha256: e.standalone.sha256 });
  }
  return { builds, assets };
}

async function listFromLocal() {
  const j = JSON.parse(await readFile(join(LOCAL, "builds.json"), "utf8"));
  const builds = [], assets = new Map();
  for (const raw of j.builds ?? []) {
    const e = checkEntry(raw, null);
    if (!e) continue;
    builds.push(e);
    assets.set(`${e.id}/standalone`, { file: join(LOCAL, `${e.id}-standalone.zip`), size: e.standalone.size, sha256: e.standalone.sha256 });
  }
  return { builds, assets };
}

let refreshing;
async function buildList() {
  if (Date.now() - listCache.at < LIST_TTL_MS) return listCache;
  refreshing ??= refreshList().finally(() => { refreshing = undefined; });
  return refreshing;
}

async function refreshList() {
  const l = LOCAL ? await listFromLocal() : await listFromGitHub();
  const rank = { stable: 0, latest: 1, test: 2 };
  l.builds.sort((a, b) => rank[a.channel] - rank[b.channel] || b.date.localeCompare(a.date));
  listCache = { at: Date.now(), ...l };
  return listCache;
}

const inFlight = new Map();

/** Download/cache a bundle with concurrent de-duplication and size + sha256 checks. */
export async function bundleFile(id, fetcher = gh) {
  const { assets } = await buildList();
  const a = assets.get(id);
  if (!a) return null;
  if (a.file) return a.file;
  const path = join(CACHE, `${a.sha256}.zip`);
  try {
    const st = await stat(path);
    if (st.isFile() && st.size === a.size) return path;
  } catch { /* not cached yet or size mismatch */ }
  const existing = inFlight.get(a.sha256);
  if (existing) return existing;
  const task = (async () => {
    const r = await fetcher(a.url, "application/octet-stream");
    if (!r.ok) throw new Error(`GitHub asset: HTTP ${r.status}`);
    const data = Buffer.from(await r.arrayBuffer());
    if (data.length !== a.size) throw new Error(`asset ${id}: size ${data.length} does not match listed ${a.size}`);
    const sum = createHash("sha256").update(data).digest("hex");
    if (sum !== a.sha256) throw new Error(`asset ${id}: sha256 mismatch`);
    await mkdir(CACHE, { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, data);
      await rename(tmp, path);
    } finally {
      await unlink(tmp).catch(() => {});
    }
    return path;
  })();
  inFlight.set(a.sha256, task);
  try { return await task; } finally { inFlight.delete(a.sha256); }
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png",
  ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2", ".ico": "image/x-icon", ".webp": "image/webp", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8" };

const SECURITY = {
  "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
};

function send(res, code, body, type = "application/json") {
  res.writeHead(code, { ...SECURITY, "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function serveFile(res, path, headers = {}) {
  const s = await stat(path);
  res.writeHead(200, { ...SECURITY, "content-type": MIME[extname(path)] ?? "application/octet-stream", "content-length": s.size, ...headers });
  createReadStream(path).pipe(res);
}

export const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method" });
    if (url.pathname === "/api/builds") {
      const { builds } = await buildList();
      return send(res, 200, { schema: 1, repo: REPO, builds });
    }
    if (url.pathname.startsWith("/api/bundle/")) {
      const id = url.pathname.slice("/api/bundle/".length);
      if (!/\/standalone$/.test(id) || !ID_RE.test(id.replace(/\/standalone$/, ""))) return send(res, 400, { error: "bad id" });
      const path = await bundleFile(id);
      if (!path) return send(res, 404, { error: "unknown build" });
      return serveFile(res, path, { "content-type": "application/zip", "cache-control": "public, max-age=31536000, immutable" });
    }
    if (url.pathname === "/healthz") return send(res, 200, { ok: true });
    // the page (single page app: unknown paths get index.html)
    const rel = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
    if (rel.includes("..")) return send(res, 400, { error: "path" });
    let path = join(DIST, rel);
    try { if (!(await stat(path)).isFile()) throw 0; } catch { path = join(DIST, "index.html"); }
    const immutable = rel.startsWith("assets/");
    return serveFile(res, path, { "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache" });
  } catch (e) {
    console.error(e);
    send(res, 502, { error: e instanceof Error ? e.message : String(e) });
  }
});

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1]))
  server.listen(PORT, () => console.log(`raven-flasher on :${PORT} (${LOCAL ? `local builds ${LOCAL}` : `GitHub ${REPO}`})`));
