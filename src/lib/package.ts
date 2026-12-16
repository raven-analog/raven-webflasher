// RAVEN's standalone package (raven-<version>-<git>-standalone.zip, built by
// `python -m raven_analog.standalone build` in raven-analog/raven): `index` plus `files/<path>`,
// an extracted version that the goggles' tgd commits as is. Read here, checked against the
// index (every file's size and sha256), before anything is uploaded.
import { sha256Hex } from "./builds.ts";

export interface PkgFile { path: string; mode: number; label: string; sha256: string; size: number; data: Uint8Array }
export interface Package { index: string; version: string; id: string; dir: string; files: PkgFile[] }

const MAX_FILES = 512;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;

async function inflateBounded(raw: Uint8Array, expectedSize: number, name: string): Promise<Uint8Array> {
  const stream = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > expectedSize) {
      await reader.cancel().catch(() => {});
      throw new Error(`package: ${name} exceeds declared size`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

/** The zip's entries (stored or deflated), by name. Enough for our own packages, no more. */
export async function unzip(zip: Uint8Array): Promise<Map<string, Uint8Array>> {
  if (zip.length < 22) throw new Error("package: not a zip file");
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--)
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("package: not a zip file");
  const disk = dv.getUint16(eocd + 4, true), cdDisk = dv.getUint16(eocd + 6, true);
  const diskCount = dv.getUint16(eocd + 8, true), count = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true), cdOffset = dv.getUint32(eocd + 16, true);
  if (disk !== 0 || cdDisk !== 0 || diskCount !== count || count > MAX_FILES || cdOffset + cdSize > eocd)
    throw new Error("package: damaged zip directory");
  let p = cdOffset;
  let totalBytes = 0;
  const cdEnd = cdOffset + cdSize;
  const out = new Map<string, Uint8Array>();
  for (let n = 0; n < count; n++) {
    if (p + 46 > cdEnd || dv.getUint32(p, true) !== 0x02014b50) throw new Error("package: damaged zip directory");
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), size = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    if (p + 46 + nlen + xlen + clen > cdEnd) throw new Error("package: damaged zip directory");
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (out.has(name)) throw new Error(`package: duplicate zip entry ${name}`);
    if (name.endsWith("/")) { out.set(name, new Uint8Array(0)); continue; }
    if (size > MAX_FILE_BYTES || totalBytes + size > MAX_TOTAL_BYTES) throw new Error(`package: ${name} exceeds size limit`);
    totalBytes += size;
    if (local + 30 > cdOffset || dv.getUint32(local, true) !== 0x04034b50) throw new Error(`package: damaged entry ${name}`);
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    if (start + csize > cdOffset) throw new Error(`package: ${name} extends past central directory`);
    const raw = zip.subarray(start, start + csize);
    let data: Uint8Array;
    if (method === 0) data = raw.slice();
    else if (method === 8) data = await inflateBounded(raw, size, name);
    else throw new Error(`package: ${name} uses zip method ${method}`);
    if (data.length !== size) throw new Error(`package: ${name} has the wrong size`);
    out.set(name, data);
  }
  return out;
}

const SAFE = /^[A-Za-z0-9._+-]+(\/[A-Za-z0-9._+-]+)*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MODE_RE = /^[0-7]{3,4}$/;
const SIZE_RE = /^\d+$/;

/** Parse and verify a package: the index names every file once, each one matches its hash. */
export async function readPackage(zip: Uint8Array): Promise<Package> {
  const entries = await unzip(zip);
  const idx = entries.get("index");
  if (!idx) throw new Error("package: no index");
  const index = new TextDecoder().decode(idx);
  const lines = index.split("\n").filter(Boolean);
  if (!/^raven-index 1$/.test(lines[0] ?? "")) throw new Error("package: not a RAVEN standalone package");
  const get = (k: string) => lines.find((l) => l.startsWith(`${k} `))?.split(" ")[1] ?? "";
  const version = get("version"), id = get("id");
  if (!version || !/^[0-9a-f]{8}$/.test(id)) throw new Error("package: index lacks version or id");
  const files: PkgFile[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    if (!l.startsWith("file ")) continue;
    const parts = l.split(" ");
    if (parts.length !== 6) throw new Error("package: malformed index entry");
    const [, path, mode, label, sha256, sizeStr] = parts;
    if (!SAFE.test(path) || path.split("/").some((s) => s === "." || s === "..")) throw new Error(`package: bad path ${path}`);
    if (seen.has(path)) throw new Error(`package: duplicate index entry ${path}`);
    seen.add(path);
    if (!MODE_RE.test(mode) || !SHA256_RE.test(sha256) || !SIZE_RE.test(sizeStr)) throw new Error(`package: bad metadata for ${path}`);
    const declaredSize = Number(sizeStr);
    if (!Number.isSafeInteger(declaredSize)) throw new Error(`package: bad size for ${path}`);
    const data = entries.get(`files/${path}`);
    if (!data) throw new Error(`package: ${path} is missing`);
    if (data.length !== declaredSize || (await sha256Hex(data)) !== sha256) throw new Error(`package: ${path} does not match its index entry`);
    files.push({ path, mode: Number.parseInt(mode, 8), label, sha256, size: data.length, data });
  }
  for (const name of entries.keys()) {
    if (name.startsWith("files/") && !name.endsWith("/") && !seen.has(name.slice("files/".length)))
      throw new Error(`package: unindexed file ${name}`);
  }
  if (!files.some((f) => f.path === "bin/tgd")) throw new Error("package: no bin/tgd");
  return { index, version, id, dir: `v${version}-${id}`, files };
}
