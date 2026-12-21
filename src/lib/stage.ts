// G3 only. Compress individual verified files, never extract the release ZIP on
// the goggles. tgd itself always takes the ordinary upload path. It checks the
// uncompressed files against the original index before committing the stage.
import type { GogglesAdb, Upload } from "./adb.ts";
import { RAVEN } from "./install-mode.ts";
import type { Package } from "./package.ts";

// Only reuse large data files on updates. Match the bytes on disk against
// the incoming index. Missing utilities or a changed file mean a normal send.
async function copyAssets(dev: GogglesAdb, pkg: Package) {
  const copied = new Set<string>();
  const candidates = pkg.files.filter(f => f.label === "file" && f.mode === 0o644 &&
    f.size >= 32 * 1024 && f.path !== "bin/tgd");
  // Paths and hashes have already passed readPackage's strict allowlists.
  while (candidates.length) {
    const batch = candidates.splice(0, 10);
    const commands = batch.map(f => `copy_asset '${f.path}' ${f.sha256}`);
    const r = await dev.sh(`copy_asset() {
      src="${RAVEN.root}/current/$1"
      dst="${RAVEN.stage}/files/$1"
      [ -f "$src" ] && [ ! -L "$src" ] || return 0
      sum=$(busybox sha256sum < "$src" 2>/dev/null) || return 0
      [ "\${sum%% *}" = "$2" ] && cp "$src" "$dst" && chmod 644 "$dst" && echo "$1"
    }
    ${commands.join("\n")}
    true`);
    if (r.code !== 0) continue;
    const confirmed = new Set(r.out.split(/\r?\n/));
    for (const f of batch) if (confirmed.has(f.path)) copied.add(f.path);
  }
  return copied;
}

async function smaller(data: Uint8Array): Promise<Uint8Array | undefined> {
  if (data.length < 32 * 1024 || typeof CompressionStream === "undefined") return;
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  // Avoid additional disk writes for things like an already-compressed JPEG.
  if (compressed.length <= data.length * 0.8) return compressed;
}

export async function sendStage(dev: GogglesAdb, pkg: Package, gunzip: boolean, update: boolean,
  progress: (done: number, total: number) => void) {
  const copied = update ? await copyAssets(dev, pkg) : new Set<string>();
  const files: Upload[] = [];
  const unpack: string[] = [];
  let original = 0;
  for (const f of pkg.files) {
    const path = `${RAVEN.stage}/files/${f.path}`;
    original += f.size;
    if (copied.has(f.path)) continue;
    const gz = gunzip && path !== RAVEN.stageTgd ? await smaller(f.data) : undefined;
    if (gz) {
      // Numeric names outside files/ cannot collide with an entry in the index.
      const tmp = `${RAVEN.stage}/${files.length}.gz`;
      files.push({ path: tmp, data: gz, mode: 0o600 });
      // readPackage has restricted path components to letters, digits and ._+-.
      unpack.push(`busybox gunzip -c < ${tmp} > '${path}' && chmod ${f.mode.toString(8)} '${path}' && rm -f ${tmp}`);
    } else {
      files.push({ path, data: f.data, mode: f.mode });
    }
  }
  const index = new TextEncoder().encode(pkg.index);
  files.push({ path: `${RAVEN.stage}/index`, data: index, mode: 0o644 });
  original += index.length;
  const total = files.reduce((n, f) => n + f.data.length, 0);
  let done = 0;
  await dev.pushMany(files, n => { done += n; progress(done, total); });

  // Keep shell commands short even on older ADB transports. A failed stage
  // must never reach commit, which would otherwise execute the staged tgd.
  unpack.push(`chmod 755 ${RAVEN.stageTgd}`);
  while (unpack.length) {
    const result = await dev.sh(`umask 022; ${unpack.splice(0, 6).join(" && ")}`);
    if (result.code !== 0) throw new Error(`cannot finish upload: ${result.out.trim().slice(-200) || "stage command failed"}`);
  }
  return { total, original };
}
