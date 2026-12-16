// Remote GitHub cache tests: asset size verification, corrupted cache recovery, and concurrent dedupe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cacheDir = await mkdtemp(join(tmpdir(), "raven-cache-"));
delete process.env.LOCAL_BUILDS;
process.env.CACHE_DIR = cacheDir;

const pkgBytes = Buffer.from("PK mock remote standalone bundle");
const pkgSha = createHash("sha256").update(pkgBytes).digest("hex");
let assetFetches = 0;

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const s = String(url);
  if (s.includes("/releases?")) {
    return new Response(JSON.stringify([{
      draft: false,
      prerelease: false,
      tag_name: "v0.1.08",
      published_at: "2026-12-16T00:00:00Z",
      assets: [
        { name: "raven-0.1.08-g3.json", url: "https://mock.gh/entry.json" },
        { name: "raven-0.1.08-g3-standalone.zip", url: "https://mock.gh/pkg.zip", size: pkgBytes.length },
        { name: "raven-bad-size.json", url: "https://mock.gh/bad.json" },
        { name: "raven-bad-size-standalone.zip", url: "https://mock.gh/bad.zip", size: 999 },
      ],
    }]), { status: 200 });
  }
  if (s === "https://mock.gh/entry.json") {
    return new Response(JSON.stringify({
      id: "raven-0.1.08-g3", channel: "stable", title: "RAVEN 0.1.08",
      standalone: { size: pkgBytes.length, sha256: pkgSha },
    }), { status: 200 });
  }
  if (s === "https://mock.gh/bad.json") {
    return new Response(JSON.stringify({
      id: "raven-bad-size", channel: "stable",
      standalone: { size: 12, sha256: "b".repeat(64) },
    }), { status: 200 });
  }
  if (s === "https://mock.gh/pkg.zip") {
    assetFetches++;
    await new Promise((r) => setTimeout(r, 40));
    return new Response(pkgBytes, { status: 200 });
  }
  return realFetch(url, init);
};

const { server } = await import("../server.mjs");
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

test("skips release asset size mismatch, dedupes concurrent fetches, and recovers corrupted cache", async () => {
  const list = await (await realFetch(`${base}/api/builds`)).json();
  assert.deepEqual(list.builds.map((b) => b.id), ["raven-0.1.08-g3"]);

  // Poison cache with truncated file of wrong length
  await writeFile(join(cacheDir, `${pkgSha}.zip`), Buffer.from("bad"));

  // Issue 4 concurrent requests; server must re-download once and serve full verified bytes to all 4
  assetFetches = 0;
  const responses = await Promise.all([1, 2, 3, 4].map(() => realFetch(`${base}/api/bundle/raven-0.1.08-g3/standalone`)));
  assert.equal(assetFetches, 1);
  for (const r of responses) {
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), pkgBytes);
  }
});

test.after(() => {
  globalThis.fetch = realFetch;
  server.close();
});
