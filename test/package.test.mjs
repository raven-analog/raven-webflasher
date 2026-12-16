// The standalone package reader: zip (stored and deflated), index, per-file hashes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { readPackage } from "../src/lib/package.ts";

function zip(entries) {
  const loc = [], cen = [];
  let off = 0;
  for (const [name, data, deflate] of entries) {
    const n = Buffer.from(name), body = deflate ? deflateRawSync(data) : Buffer.from(data);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(deflate ? 8 : 0, 8);
    h.writeUInt32LE(body.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(deflate ? 8 : 0, 10);
    c.writeUInt32LE(body.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    loc.push(h, n, body); cen.push(c, n); off += 30 + n.length + body.length;
  }
  const cd = Buffer.concat(cen), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return new Uint8Array(Buffer.concat([...loc, cd, e]));
}
const sha = (b) => createHash("sha256").update(b).digest("hex");
const tgd = Buffer.from("\x7fELF tgd"), rc = Buffer.from("on property:dji.raven.boot=1\n".repeat(20));
const index = (files) => ["raven-index 1", "version 0.1.00", "id 1805ada0", "sdk 1",
  ...files.map(([p, d, m]) => `file ${p} ${m} ${m === "0755" ? "exec" : "file"} ${sha(d)} ${d.length}`),
  "preload lib/loader.so", "boot_rc boot.rc", ""].join("\n");
const files = [["bin/tgd", tgd, "0755"], ["boot.rc", rc, "0644"]];

test("reads and checks a package", async () => {
  const p = await readPackage(zip([["index", Buffer.from(index(files)), true], ["files/bin/tgd", tgd, false], ["files/boot.rc", rc, true]]));
  assert.equal(p.dir, "v0.1.00-1805ada0");
  assert.deepEqual(p.files.map((f) => [f.path, f.mode]), [["bin/tgd", 0o755], ["boot.rc", 0o644]]);
  assert.deepEqual(Buffer.from(p.files[1].data), rc);
});

test("refuses a file that doesn't match its index entry, a missing one, a bad path", async () => {
  const bad = Buffer.from("other");
  await assert.rejects(readPackage(zip([["index", Buffer.from(index(files))], ["files/bin/tgd", bad], ["files/boot.rc", rc]])), /does not match/);
  await assert.rejects(readPackage(zip([["index", Buffer.from(index(files))], ["files/bin/tgd", tgd]])), /missing/);
  const evil = [["../etc/x", tgd, "0644"], ...files];
  await assert.rejects(readPackage(zip([["index", Buffer.from(index(evil))], ["files/bin/tgd", tgd]])), /bad path/);
  await assert.rejects(readPackage(zip([["index", Buffer.from("tinkerglass-index 1\n")]])), /not a RAVEN/);
});

test("refuses duplicate entries, extra unindexed files, damaged directory bounds, and deflate overflow", async () => {
  await assert.rejects(
    readPackage(zip([["index", Buffer.from(index(files))], ["files/bin/tgd", tgd], ["files/bin/tgd", tgd], ["files/boot.rc", rc]])),
    /duplicate zip entry/
  );
  await assert.rejects(
    readPackage(zip([["index", Buffer.from(index([...files, ["boot.rc", rc, "0644"]]))], ["files/bin/tgd", tgd], ["files/boot.rc", rc]])),
    /duplicate index entry/
  );
  await assert.rejects(
    readPackage(zip([["index", Buffer.from(index(files))], ["files/bin/tgd", tgd], ["files/boot.rc", rc], ["files/extra.bin", Buffer.from("surprise")]])),
    /unindexed file/
  );
  // Claim a compressed stream expands to fewer bytes than it actually produces
  const huge = Buffer.alloc(4096, 0x41);
  const badZip = Buffer.from(zip([["index", Buffer.from(index(files))], ["files/bin/tgd", tgd], ["files/boot.rc", huge, true]]));
  // Patch boot.rc uncompressed size in central directory (last entry before EOCD) to 10 bytes
  const eocdOff = badZip.length - 22;
  const cdOff = badZip.readUInt32LE(eocdOff + 16);
  let p = cdOff;
  for (let i = 0; i < 2; i++) p += 46 + badZip.readUInt16LE(p + 28) + badZip.readUInt16LE(p + 30) + badZip.readUInt16LE(p + 32);
  badZip.writeUInt32LE(10, p + 24);
  await assert.rejects(readPackage(new Uint8Array(badZip)), /exceeds declared size/);

  // Damaged central directory bounds
  const trunc = Buffer.from(zip([["index", Buffer.from(index(files))]]));
  trunc.writeUInt32LE(0x7fffffff, trunc.length - 10);
  await assert.rejects(readPackage(new Uint8Array(trunc)), /damaged zip directory/);
});
