import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareN3Selinux, readSelinux, SELINUX_QUERY, N3_SETENFORCE, SHELL_ID, SHELL_CONTEXT, selinuxDetails, selinuxSummary } from "../src/lib/selinux.ts";
import { RealGoggles } from "../src/lib/goggles.ts";
import { IDENTITY_QUERY } from "../src/lib/models.ts";

test("readback keeps output and exit code and recognizes successful fallback output", async () => {
  for (const [out, mode] of [
    ["Permissive\r\n", "Permissive"], ["Enforcing\n", "Enforcing"],
    ["0\n", "Permissive"], ["1\n", "Enforcing"], ["Disabled\n", "Disabled"],
    ["/system/bin/sh: getenforce: not found\r\n0\r\n", "Permissive"],
  ]) {
    const calls = [];
    const result = await readSelinux(async cmd => { calls.push(cmd); return { code: 0, out }; });
    assert.deepEqual(result, { mode, code: 0, out });
    assert.deepEqual(calls, [SELINUX_QUERY]);
  }
});

test("denied, failed, empty and ambiguous readbacks never claim a known mode", async () => {
  for (const [code, out] of [
    [1, "cat: /sys/fs/selinux/enforce: Permission denied\n"],
    [0, "Permission denied\n"], [1, "Permissive\n"], [-1, "Permissive\n"],
    [0, ""], [0, "not permissive\n"], [0, "unexpected output\n"],
  ]) {
    const result = await readSelinux(async () => ({ code, out }));
    assert.deepEqual(result, { mode: "unknown", code, out });
    assert.match(selinuxSummary(result), /could not determine/);
    assert.ok(selinuxDetails(result).includes(`Exit code: ${code}`));
    assert.ok(selinuxDetails(result).includes(out || "(empty)"));
  }
});

test("transport exceptions remain available as query errors", async () => {
  const result = await readSelinux(async () => { throw new Error("USB disconnected"); });
  assert.deepEqual(result, { mode: "unknown", code: null, out: "", error: "USB disconnected" });
  assert.match(selinuxDetails(result), /Exit code: unavailable/);
  assert.match(selinuxDetails(result), /Query error: USB disconnected/);
});

test("N3 blocked state exposes diagnostics; failed preflight stops before upload", async () => {
  for (const [code, out, mode] of [[0, "Enforcing\n", "Enforcing"], [1, "Permission denied\n", "unknown"]]) {
    const calls = [];
    const g = new RealGoggles();
    g.need = () => ({ sh: async cmd => {
      calls.push(cmd);
      if (cmd === IDENTITY_QUERY) return { code: 0, out: "e3t_zv300\ne3t\n29024\n\n" };
      if (cmd === SELINUX_QUERY) return { code, out };
      return { code: 0, out: "" };
    } });
    const state = await g.state();
    assert.equal(state.permissive, false);
    assert.deepEqual(state.selinux, { mode, code, out,
      preparation: { code: 0, out: "", before: { mode, code, out },
        identity: { code: 0, out: "" }, context: { code: 0, out: "" } },
    });
    calls.length = 0;
    const steps = [];
    await assert.rejects(g.run({}, { step: s => steps.push(s) }), error => {
      assert.ok(error.message.includes(selinuxSummary(state.selinux)));
      assert.ok(error.message.includes(selinuxDetails(state.selinux)));
      return true;
    });
    assert.deepEqual(steps, ["check"]);
    assert.deepEqual(calls, [SELINUX_QUERY]);
  }
});

test("N3 with existing ADB prepares SELinux and verifies readback", async () => {
  const calls = [];
  let mode = "Enforcing";
  const g = new RealGoggles();
  g.need = () => ({ sh: async cmd => {
    calls.push(cmd);
    if (cmd === IDENTITY_QUERY) return { code: 0, out: "e3t_zv300\ne3t\n29024\n\n" };
    if (cmd === SELINUX_QUERY) return { code: 0, out: mode };
    if (cmd === N3_SETENFORCE) { mode = "Permissive"; return { code: 0, out: "" }; }
    return { code: 0, out: "" };
  } });
  g.enable = () => { throw new Error("must not need USB enable"); };
  const state = await g.state();
  assert.equal(state.permissive, true);
  assert.equal(state.selinux.mode, "Permissive");
  assert.deepEqual(calls.slice(0, 6), [IDENTITY_QUERY, SELINUX_QUERY, SHELL_ID, SHELL_CONTEXT, N3_SETENFORCE, SELINUX_QUERY]);
  assert.match(selinuxDetails(state.selinux), /before preparation: Enforcing/);
  calls.length = 0;
  await g.state();
  assert.ok(!calls.includes(N3_SETENFORCE), "already permissive needs no preparation");
});

test("N3 preparation skips unrelated states and never trusts command success alone", async () => {
  for (const out of ["Permissive", "Disabled", "unexpected output", ""]) {
    const calls = [];
    await prepareN3Selinux(async cmd => { calls.push(cmd); return { code: 0, out }; });
    assert.deepEqual(calls, [SELINUX_QUERY]);
  }
  for (const result of [{ code: 0, out: "" }, { code: 1, out: "Permission denied" }, new Error("USB disconnected")]) {
    const calls = [];
    const check = await prepareN3Selinux(async cmd => {
      calls.push(cmd);
      if (cmd === SELINUX_QUERY) return { code: 0, out: "Enforcing" };
      if (result instanceof Error) throw result;
      return result;
    });
    assert.equal(check.mode, "Enforcing");
    assert.deepEqual(calls, [SELINUX_QUERY, SHELL_ID, SHELL_CONTEXT, N3_SETENFORCE, SELINUX_QUERY]);
    assert.ok(selinuxDetails(check).includes(result instanceof Error ? result.message : result.out || "(empty)"));
  }
});

test("unsupported N3 firmware exits before SELinux preparation", async () => {
  const calls = [];
  const g = new RealGoggles();
  g.need = () => ({ sh: async cmd => {
    calls.push(cmd);
    return { code: 0, out: "e3t_zv300\ne3t\nunsupported\n\n" };
  } });
  assert.equal((await g.state()).permissive, false);
  assert.deepEqual(calls, [IDENTITY_QUERY]);
});

const deniedOutput = "getenforce: Couldn't get enforcing status: Permission denied\n" +
  "cat: /sys/fs/selinux/enforce: Permission denied\n";

test("reported N3 query denial attempts preparation and only verified Permissive unblocks", async () => {
  for (const [code, out, expected] of [[0, "Permissive\n", true], [1, deniedOutput, false], [0, "Enforcing\n", false]]) {
    const calls = [];
    let queries = 0;
    const g = new RealGoggles();
    g.need = () => ({ sh: async cmd => {
      calls.push(cmd);
      if (cmd === IDENTITY_QUERY) return { code: 0, out: "e3t_zv300\ne3t\n29024\n\n" };
      if (cmd === SELINUX_QUERY) return ++queries === 1 ? { code: 1, out: deniedOutput } : { code, out };
      if (cmd === SHELL_ID) return { code: 0, out: "uid=0(root) gid=0(root)\n" };
      if (cmd === SHELL_CONTEXT) return { code: 0, out: "u:r:su:s0\n" };
      return { code: 0, out: "" };
    } });
    const state = await g.state();
    assert.equal(state.permissive, expected);
    assert.deepEqual(calls.slice(0, 6), [IDENTITY_QUERY, SELINUX_QUERY, SHELL_ID, SHELL_CONTEXT, N3_SETENFORCE, SELINUX_QUERY]);
    const details = selinuxDetails(state.selinux);
    assert.ok(details.includes(deniedOutput));
    assert.match(details, /before preparation: unknown/);
    assert.match(details, /uid=0\(root\)/);
    assert.match(details, /u:r:su:s0/);
    if (!expected) {
      calls.length = 0;
      const steps = [];
      await assert.rejects(g.run({}, { step: s => steps.push(s) }));
      assert.deepEqual(steps, ["check"]);
      assert.deepEqual(calls, [SELINUX_QUERY]);
    }
  }
});

test("N3 su:s0 denial falls back to dji_services and verifies Permissive", async () => {
  const calls = [];
  let prepared = false, serviceCalls = 0;
  const g = new RealGoggles();
  g.need = () => ({ usb: {}, sh: async cmd => {
    calls.push(cmd);
    if (cmd === IDENTITY_QUERY) return { code: 0, out: "e3t_zv300\ne3t\n29024\n\n" };
    if (cmd === SELINUX_QUERY) return prepared ? { code: 0, out: "Permissive\n" } : { code: 1, out: deniedOutput };
    if (cmd === SHELL_ID) return { code: 0, out: "uid=0(root) context=u:r:su:s0\n" };
    if (cmd === SHELL_CONTEXT) return { code: 0, out: "u:r:su:s0\n" };
    if (cmd === N3_SETENFORCE) return { code: 1, out: "setenforce: Permission denied\n" };
    return { code: 0, out: "@@RAVEN_OFF\n@@TG_OFF\n@@USB\nnormal\n@@PRELOAD\n@@PROGRAMS\n@@BOOTCMD\n@@END" };
  } });
  g.prepareN3Service = async () => { serviceCalls++; prepared = true; return { reply: 0x00 }; };

  const state = await g.state();
  assert.equal(serviceCalls, 1);
  assert.equal(state.permissive, true);
  assert.equal(state.selinux.mode, "Permissive");
  assert.equal(state.selinux.servicePreparation.reply, 0x00);
  assert.equal(state.selinux.servicePreparation.before.mode, "unknown");
  assert.match(selinuxDetails(state.selinux), /setenforce 0 \(dji_services\)/);
  assert.match(selinuxDetails(state.selinux), /N3 service reply: 0x00/);
});

test("N3 service preparation never unblocks without verified Permissive readback", async () => {
  const g = new RealGoggles();
  g.need = () => ({ usb: {}, sh: async cmd => {
    if (cmd === IDENTITY_QUERY) return { code: 0, out: "e3t_zv300\ne3t\n29024\n\n" };
    if (cmd === SELINUX_QUERY) return { code: 1, out: deniedOutput };
    if (cmd === SHELL_CONTEXT) return { code: 0, out: "u:r:su:s0\n" };
    return { code: 1, out: "Permission denied\n" };
  } });
  g.prepareN3Service = async () => ({ reply: 0x00 });
  const state = await g.state();
  assert.equal(state.permissive, false);
  assert.equal(state.selinux.mode, "unknown");
  assert.equal(state.selinux.servicePreparation.reply, 0x00);
});

test("unknown without a valid denied response does not trigger preparation", async () => {
  for (const result of [{ code: -1, out: deniedOutput }, { code: 1, out: "I/O error" }, new Error("USB disconnected")]) {
    const calls = [];
    const check = await prepareN3Selinux(async cmd => {
      calls.push(cmd);
      if (result instanceof Error) throw result;
      return result;
    });
    assert.equal(check.mode, "unknown");
    assert.deepEqual(calls, [SELINUX_QUERY]);
  }
});

test("identity diagnostic errors are retained and cannot establish SELinux success", async () => {
  const check = await prepareN3Selinux(async cmd => {
    if (cmd === SELINUX_QUERY) return { code: 1, out: deniedOutput };
    if (cmd === SHELL_ID) throw new Error("identity unavailable");
    if (cmd === SHELL_CONTEXT) return { code: 1, out: "id: unknown option -Z" };
    return { code: 1, out: "setenforce: Permission denied" };
  });
  assert.equal(check.mode, "unknown");
  const details = selinuxDetails(check);
  assert.match(details, /Shell identity error: identity unavailable/);
  assert.match(details, /Shell context exit code: 1/);
  assert.match(details, /id: unknown option -Z/);
  assert.match(details, /Preparation output: setenforce: Permission denied/);
});
