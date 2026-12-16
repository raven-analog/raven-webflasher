// Client build manifest and bundle download verification tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fetchBuilds, loadBuild } from "../src/lib/builds.ts";

const sha = (b) => createHash("sha256").update(b).digest("hex");

test("fetchBuilds rejects malformed build entries", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({
        schema: 1,
        builds: [{ id: "raven-0.1.08", channel: "stable", firmware: [], standalone: { size: 0, sha256: "a".repeat(64), url: "/api/bundle/raven-0.1.08/standalone" } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    await assert.rejects(fetchBuilds(), /malformed build entry/);

    const valid = {
      id: "raven-0.1.08",
      channel: "stable",
      title: "RAVEN 0.1.08",
      notes: "",
      date: "2026-12-16",
      git: "0618442",
      mod_version: "0.1.08",
      core: "1.0.0",
      firmware: ["01.00.0600"],
      standalone: { size: 5, sha256: "b".repeat(64), url: "/api/bundle/raven-0.1.08/standalone" },
    };
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ schema: 1, builds: [valid] }), { status: 200 });
    const builds = await fetchBuilds();
    assert.equal(builds.length, 1);
    assert.equal(builds[0].id, "raven-0.1.08");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("loadBuild verifies exact byte count, sha256, and cancellation", async () => {
  const payload = Buffer.from("PK_RAVEN_TEST_PAYLOAD");
  const baseBuild = {
    id: "raven-0.1.08-test",
    channel: "test",
    title: "RAVEN Test",
    notes: "",
    date: "2026-12-16",
    git: "0618442",
    mod_version: "0.1.08",
    core: "1.0.0",
    firmware: ["01.00.0600"],
    standalone: { size: payload.length, sha256: sha(payload), url: "/api/bundle/raven-0.1.08-test/standalone" },
  };
  const realFetch = globalThis.fetch;
  try {
    // 1. Exact size & sha passes
    globalThis.fetch = async () => new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
    const res = await loadBuild(baseBuild, () => {});
    assert.deepEqual(Buffer.from(res.zip), payload);

    // 2. Truncated stream fails with exact size error
    globalThis.fetch = async () => new Response(payload.subarray(0, 5), { status: 200 });
    await assert.rejects(loadBuild(baseBuild, () => {}), /does not match expected/);

    // 3. Oversized stream aborts early
    globalThis.fetch = async () => new Response(Buffer.concat([payload, Buffer.from("extra")]), { status: 200 });
    await assert.rejects(loadBuild(baseBuild, () => {}), /exceeds expected/);

    // 4. Caller AbortSignal cancels cleanly
    const ac = new AbortController();
    globalThis.fetch = async (_u, init) => {
      assert.ok(init?.signal);
      ac.abort(new Error("user cancelled"));
      if (init.signal.aborted) throw init.signal.reason;
      return new Response(payload, { status: 200 });
    };
    await assert.rejects(loadBuild(baseBuild, () => {}, ac.signal), /user cancelled/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
