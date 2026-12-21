import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { GogglesAdb } from "../src/lib/adb.ts";
import { RealGoggles } from "../src/lib/goggles.ts";
import { RAVEN } from "../src/lib/install-mode.ts";

const file = (path, data, mode = 0o644) => ({
  path, data, size: data.length, mode, label: mode === 0o644 ? "file" : "exec",
  sha256: createHash("sha256").update(data).digest("hex"),
});
const pkg = { index: "original index", files: [
  file("bin/tgd", Buffer.alloc(65536, 1), 0o755),
  file("fonts/a.tgf", Buffer.alloc(65536, 2)),
  file("assets/b.jpg", randomBytes(65536)),
] };

function fixture({ gunzip = true, failWrite = false, failShell = false, copies } = {}) {
  const events = [], writes = [], commands = [], progress = [];
  const dev = new GogglesAdb({ async sync() {
    events.push("open");
    return {
      async write({ filename, file, permission }) {
        events.push("write");
        if (failWrite && writes.length === 1) throw new Error("USB disconnected");
        const data = Buffer.from(await new Response(file).arrayBuffer());
        writes.push({ filename, data, permission });
      },
      async dispose() { events.push("close"); },
    };
  } }, {});
  dev.sh = async cmd => {
    commands.push(cmd);
    if (cmd.includes("copy_asset")) return { code: 0, out: copies };
    if (cmd.includes("mkdir")) return { code: 0, out: gunzip ? "gunzip\r\n" : "" };
    return failShell ? { code: 1, out: "unpack error" } : { code: 0, out: "" };
  };
  const g = new RealGoggles();
  g.need = () => dev;
  const upload = () => g.upload(pkg, { log() {}, progress: (done, total) => progress.push([done, total]) }, copies !== undefined);
  return { upload, events, writes, commands, progress };
}

test("G3 reuses sync and compresses only worthwhile files, preserving tgd and index", async () => {
  const f = fixture();
  await f.upload();
  assert.deepEqual(f.events, ["open", "write", "write", "write", "write", "close"]);
  const [tgd, font, jpeg, index] = f.writes;
  assert.equal(tgd.filename, RAVEN.stageTgd);
  assert.equal(tgd.permission, 0o755);
  assert.deepEqual(tgd.data, pkg.files[0].data);
  assert.equal(font.filename, `${RAVEN.stage}/1.gz`);
  assert.deepEqual(gunzipSync(font.data), pkg.files[1].data);
  assert.deepEqual(jpeg.data, pkg.files[2].data);
  assert.equal(index.data.toString(), pkg.index);
  assert.match(f.commands.at(-1), /gunzip -c .*files\/fonts\/a.tgf.*chmod 644.*chmod 755/);
  const bytes = f.writes.reduce((n, w) => n + w.data.length, 0);
  assert.deepEqual(f.progress.at(-1), [bytes, bytes]);
});

test("G3 without gunzip sends all files unchanged", async () => {
  const f = fixture({ gunzip: false });
  await f.upload();
  assert.deepEqual(f.writes.slice(0, -1).map(w => w.data), pkg.files.map(p => p.data));
  assert.doesNotMatch(f.commands.at(-1), /gunzip/);
});

test("failed sends dispose sync and stop before the index, unpack errors reject", async () => {
  const f = fixture({ failWrite: true });
  await assert.rejects(f.upload(), /USB disconnected/);
  assert.deepEqual(f.events, ["open", "write", "write", "close"]);
  assert.equal(f.commands.length, 1);
  await assert.rejects(fixture({ failShell: true }).upload(), /unpack error/);
});

test("updates skip only confirmed assets and always send the installer", async () => {
  const f = fixture({ gunzip: false, copies: "fonts/a.tgf\r\nbin/tgd\r\n" });
  await f.upload();
  const copy = f.commands.find(cmd => cmd.includes("copy_asset"));
  assert.ok(copy.includes(`copy_asset 'fonts/a.tgf' ${pkg.files[1].sha256}`));
  assert.ok(copy.includes(`copy_asset 'assets/b.jpg' ${pkg.files[2].sha256}`));
  assert.doesNotMatch(copy, /bin\/tgd/);
  assert.deepEqual(f.writes.map(w => w.filename), [
    RAVEN.stageTgd, `${RAVEN.stage}/files/assets/b.jpg`, `${RAVEN.stage}/index`,
  ]);
  const fallback = fixture({ copies: "" });
  await fallback.upload();
  assert.equal(fallback.writes.length, pkg.files.length + 1);
});
