import { test } from "node:test";
import assert from "node:assert/strict";
import { GogglesAdb, NoAdbError } from "../src/lib/adb.ts";
import { RealGoggles } from "../src/lib/goggles.ts";
import { compatible, identify, IDENTITY_QUERY } from "../src/lib/models.ts";

const g3 = "e3t_zv902\ne3t\n38460\n10.00.67.17\n";
const n3 = "e3t\r\ne3t_zv300\r\n29024\r\n\r\n";
const pkg = { firmware: ["01.00.1600"], standalone: {} };

test("identify G3 and N3 from product name or device and the corresponding build", () => {
  assert.deepEqual(identify(g3), { model: "G3", firmware: "01.00.1600", firmwareOk: true });
  assert.deepEqual(identify(n3), { model: "N3", firmware: "01.00.0900", firmwareOk: true });
  assert.equal(identify(g3.replace("38460", "29024")).firmwareOk, false);
  assert.equal(identify(g3.replace("67.17", "67.18")).firmwareOk, false);
  assert.equal(identify(n3.replace("29024", "38460")).firmwareOk, false);
});

test("missing, conflicting and unrelated product IDs never select G3 by firmware alone", () => {
  for (const raw of ["", "10.00.67.17", g3.replace("e3t_zv902", "other"),
                     g3.replace("\ne3t\n", "\ne3t_zv300\n"), g3 + "extra\n"]) {
    assert.equal(identify(raw).model, "Unknown");
    assert.equal(compatible(identify(raw), pkg), false);
  }
});

test("only a matching G3 standalone package is selectable", () => {
  assert.ok(compatible(identify(g3), pkg));
  assert.ok(!compatible(identify(g3), { standalone: {} }));
  assert.ok(!compatible(identify(g3), { firmware: pkg.firmware }));
  assert.ok(!compatible(identify(g3), { ...pkg, firmware: ["01.00.0900"] }));
  assert.ok(!compatible(identify(n3), pkg));
  assert.ok(!compatible(identify(n3), { ...pkg, firmware: ["01.00.0900"] }));
});

test("N3, unsupported firmware and failed queries stop after the identity read", async () => {
  for (const [out, code] of [[n3, 0], ["", 0], [g3, 1], [g3.replace("38460", "0"), 0]]) {
    const g = new RealGoggles();
    const calls = [];
    g.need = () => ({ sh: async cmd => { calls.push(cmd); return { out, code }; } });
    const state = await g.state();
    assert.equal(state.mode.route, "blocked");
    assert.equal(state.bootStartPossible, false);
    assert.deepEqual(calls, [IDENTITY_QUERY]);
  }
});

test("a stale G3 selection cannot be applied after switching to N3", async () => {
  const g = new RealGoggles();
  g.requirePermissive = async () => {};
  g.need = () => ({ sh: async () => ({ out: n3, code: 0 }) });
  for (const target of ["ram", "vendor"]) {
    const steps = [];
    await assert.rejects(g.run({ build: pkg }, { target, step: s => steps.push(s) }), /N3/);
    assert.deepEqual(steps, ["check"]);
  }
});

test("read-only detection always uses the picker, reads identity once and disconnects", async t => {
  for (const raw of [g3, n3, n3.replace("29024", "99999"), ""]) {
    const calls = [];
    const open = t.mock.method(GogglesAdb, "open", async pick => {
      assert.equal(pick, true);
      return {
        sh: async cmd => { calls.push(cmd); return { code: 0, out: raw }; },
        close: async () => calls.push("closed"),
      };
    });
    const g = new RealGoggles();
    const st = await g.inspect();
    assert.equal(st.model, identify(raw).model);
    assert.equal(st.mode.route, "blocked");
    assert.deepEqual(calls, [IDENTITY_QUERY, "closed"]);
    await assert.rejects(g.state(), /not connected/);
    open.mock.restore();
  }
});

test("detection stops when ADB is absent and closes on read failure", async t => {
  const g = new RealGoggles();
  const open = t.mock.method(GogglesAdb, "open", async () => { throw new NoAdbError(); });
  await assert.rejects(g.inspect(), /existing ADB/);
  assert.equal(open.mock.callCount(), 1);
  let closed = false;
  open.mock.mockImplementation(async () => ({
    sh: async () => { throw new Error("read failed"); },
    close: async () => { closed = true; },
  }));
  await assert.rejects(g.inspect(), /read failed/);
  assert.equal(closed, true);
});
