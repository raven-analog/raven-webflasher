import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";

test("one bounded refresh preserves release order and only refetches new assets", async t => {
  delete process.env.LOCAL_BUILDS;
  const { server } = await import("../server.mjs");
  const request = globalThis.fetch;
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/api/builds`;
  let active = 0, peak = 0, lists = 0, now = Date.now();
  const ids = [1, 2, 3, 4, 5, 6, 7, 8], fetched = [];
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async path => {
    if (path.includes("/releases?")) {
      lists++;
      return Response.json(ids.map(id => ({ tag_name: "v1", assets: [
        { id, name: "raven-test.json", url: String(id) },
        { name: "raven-test-standalone.zip", size: 2, url: `zip-${id}` },
      ] })));
    }
    const id = Number(path);
    fetched.push(id);
    peak = Math.max(peak, ++active);
    await setImmediate();
    if (id === 1) await setImmediate(); // duplicate 2 finishes first
    active--;
    return Response.json({ id: `raven-${id === 2 ? 1 : id}`, title: String(id),
      standalone: { size: 2, sha256: "a".repeat(64) } });
  });
  const list = async () => (await (await request(url)).json()).builds.map(b => b.title);
  const responses = await Promise.all([list(), list(), list()]);
  assert.equal(lists, 1);
  assert.equal(peak, 4);
  assert.equal(fetched.length, ids.length);
  for (const titles of responses) assert.deepEqual(titles, ["1", "3", "4", "5", "6", "7", "8"]);

  ids[0] = 9;
  now += 301_000;
  assert.deepEqual(await list(), ["9", "2", "3", "4", "5", "6", "7", "8"]);
  assert.equal(lists, 2);
  assert.deepEqual(fetched.slice(8), [9]);
});
