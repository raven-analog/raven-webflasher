// Server checks: the build list from a local folder, the package route, and refusals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "raven-builds-"));
const sha = "a".repeat(64);
const szip = Buffer.from("PK standalone package");
const ssha = createHash("sha256").update(szip).digest("hex");
await writeFile(join(dir, "raven-0.3.0-abc1234-standalone.zip"), szip);
await writeFile(join(dir, "builds.json"), JSON.stringify({ builds: [
  { id: "raven-0.3.0-abc1234", channel: "stable", title: "RAVEN 0.3.0", date: "2026-12-12",
    standalone: { size: szip.length, sha256: ssha } },
  { id: "../etc/passwd", channel: "stable", standalone: { size: 1, sha256: sha } },
  { id: "raven-bad-sha", channel: "test", standalone: { size: 1, sha256: "nope" } },
  { id: "raven-loader-only", channel: "stable", size: 1, sha256: sha },
] }));
process.env.LOCAL_BUILDS = dir;
const { server, checkEntry, checkRam } = await import("../server.mjs");
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

test("lists only valid builds", async () => {
  const j = await (await fetch(`${base}/api/builds`)).json();
  assert.equal(j.schema, 1);
  assert.deepEqual(j.builds.map((b) => b.id), ["raven-0.3.0-abc1234"]);
  assert.equal(j.builds[0].url, undefined);
});

test("serves the standalone package of a build", async () => {
  const j = await (await fetch(`${base}/api/builds`)).json();
  assert.equal(j.builds[0].standalone.url, "/api/bundle/raven-0.3.0-abc1234/standalone");
  const r = await fetch(`${base}/api/bundle/raven-0.3.0-abc1234/standalone`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/zip");
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), szip);
});

test("refuses unknown and malformed ids", async () => {
  assert.equal((await fetch(`${base}/api/bundle/raven-nothere/standalone`)).status, 404);
  assert.equal((await fetch(`${base}/api/bundle/raven-0.3.0-abc1234`)).status, 400);
  assert.equal((await fetch(`${base}/api/bundle/..%2Fserver.mjs`)).status, 400);
  assert.equal((await fetch(`${base}/api/builds`, { method: "POST" })).status, 405);
});

test("channel falls back to the release kind", () => {
  const e = { id: "raven-x", standalone: { size: 1, sha256: "a".repeat(64) } };
  assert.equal(checkEntry(e, { prerelease: true }).channel, "test");
  assert.equal(checkEntry(e, { tag_name: "v0.3.0" }).channel, "stable");
  assert.equal(checkEntry(e, { tag_name: "latest" }).channel, "latest");
});

test("rejects invalid standalone sizes in checkEntry", () => {
  const shaOk = "a".repeat(64);
  assert.equal(checkEntry({ id: "raven-zero", standalone: { size: 0, sha256: shaOk } }, null), null);
  assert.equal(checkEntry({ id: "raven-neg", standalone: { size: -10, sha256: shaOk } }, null), null);
  assert.equal(checkEntry({ id: "raven-float", standalone: { size: 1.5, sha256: shaOk } }, null), null);
  assert.equal(checkEntry({ id: "raven-huge", standalone: { size: 512 * 1024 * 1024, sha256: shaOk } }, null), null);
});

test("the N3 RAM descriptor is passed through for an N3 entry, and only when complete", () => {
  const ram = {
    root: "/data/raven/ram", data_root: "/data/raven", run_root: "/data/raven/run",
    ipc: "/data/raven/run/raven-analog", push: ["mods/twotoz_analog/", "lib/ui/"],
    entry: "mods/twotoz_analog/bin/analog_view", daemon: "mods/twotoz_analog/bin/rk_analogd",
    fonts: "lib/ui", args: ["--freq", "5865"],
  };
  const base = { id: "raven-x", model: "N3", standalone: { size: 1, sha256: "a".repeat(64) } };
  assert.deepEqual(checkEntry({ ...base, ram }, null).ram, ram);
  // dropped when the model is not N3, or the descriptor is incomplete
  assert.equal(checkEntry({ ...base, model: "G3", ram }, null).ram, undefined);
  assert.equal(checkEntry({ ...base, ram: { root: "/data/raven/ram" } }, null).ram, undefined);
  // bounded and shape-checked directly
  assert.equal(checkRam(null), null);
  assert.equal(checkRam({ ...ram, entry: "" }), null);
  assert.ok(Array.isArray(checkRam(ram).push) && checkRam({ ...ram, push: "x" }).push.length === 0);
});

test.after(() => server.close());
