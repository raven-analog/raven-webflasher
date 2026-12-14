import { test } from "node:test";
import assert from "node:assert/strict";
import { observeSelinux, readSelinux, isRootContext, SELINUX_QUERY, SHELL_ID, SHELL_CONTEXT, selinuxDetails, selinuxSummary } from "../src/lib/selinux.ts";
import { RealGoggles } from "../src/lib/goggles.ts";
import { IDENTITY_QUERY } from "../src/lib/models.ts";

const N3_ID = "e3t_zv300\ne3t_zv300\n29024\n\n";
const PROBE_OUT = "@@RAVEN_OFF\n@@TG_OFF\n@@USB\nnormal\n@@PRELOAD\n@@PROGRAMS\n@@BOOTCMD\n@@END";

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

test("observeSelinux adds the shell identity and context, read-only, and never toggles SELinux", async () => {
  const calls = [];
  const check = await observeSelinux(async cmd => {
    calls.push(cmd);
    if (cmd === SELINUX_QUERY) return { code: 1, out: "getenforce: Couldn't get enforcing status: Permission denied\n" };
    if (cmd === SHELL_ID) return { code: 0, out: "uid=0(root) gid=0(root) context=u:r:su:s0\n" };
    if (cmd === SHELL_CONTEXT) return { code: 0, out: "u:r:su:s0\n" };
    return { code: 0, out: "" };
  });
  assert.deepEqual(calls, [SELINUX_QUERY, SHELL_ID, SHELL_CONTEXT]);
  assert.equal(check.mode, "unknown");   // the su:s0 shell cannot read the mode — expected on the N3
  assert.ok(isRootContext(check));
  const details = selinuxDetails(check);
  assert.match(details, /Shell identity[\s\S]*uid=0\(root\)/);
  assert.match(details, /Shell context[\s\S]*u:r:su:s0/);
  assert.ok(!calls.some(c => /setenforce/.test(c)), "nothing is written");
});

test("isRootContext recognizes only a root domain", () => {
  assert.ok(isRootContext({ mode: "unknown", code: null, out: "", context: { code: 0, out: "u:r:su:s0\n" } }));
  assert.ok(isRootContext({ mode: "unknown", code: null, out: "", identity: { code: 0, out: "uid=0(root) gid=0(root)\n" } }));
  assert.ok(!isRootContext({ mode: "unknown", code: null, out: "",
    context: { code: 0, out: "u:r:shell:s0\n" }, identity: { code: 0, out: "uid=2000(shell)\n" } }));
  assert.ok(!isRootContext({ mode: "unknown", code: null, out: "" }));
});

test("N3 state is ready under Enforcing with a root shell and service lane; SELinux is only read", async () => {
  const calls = [];
  const g = new RealGoggles();
  g.need = () => ({ usb: {}, sh: async cmd => {
    calls.push(cmd);
    if (cmd === IDENTITY_QUERY) return { code: 0, out: N3_ID };
    if (cmd === SELINUX_QUERY) return { code: 1, out: "getenforce: Permission denied\n" };
    if (cmd === SHELL_ID) return { code: 0, out: "uid=0(root) gid=0(root)\n" };
    if (cmd === SHELL_CONTEXT) return { code: 0, out: "u:r:su:s0\n" };
    return { code: 0, out: PROBE_OUT };
  } });
  const st = await g.state();
  assert.equal(st.model, "N3");
  assert.equal(st.permissive, false, "SELinux stays Enforcing on the N3");
  assert.equal(st.ready, true);
  assert.equal(st.readyReason, undefined);
  assert.equal(st.mode.route, "standalone");
  assert.ok(!calls.some(c => /setenforce/.test(c)), "SELinux is never toggled");
});

test("guarded host devmem preparation writes only a matching selinux_state and verifies readback", async () => {
  const calls = [];
  let word = "0x01000100";
  const g = new RealGoggles();
  g.need = () => ({ sh: async cmd => {
    calls.push(cmd);
    if (cmd === SELINUX_QUERY) return { code: 1, out: "getenforce: Permission denied\n" };
    if (cmd === "busybox devmem 0x17b6648 32 2>&1") return { code: 0, out: word + "\n" };
    if (cmd === "busybox devmem 0x17b6649 8 0x00") { word = "0x01000000"; return { code: 0, out: "" }; }
    return { code: 1, out: "unexpected" };
  } });
  assert.equal(await g.makePermissive(), true);
  assert.deepEqual(calls, [
    SELINUX_QUERY,
    "busybox devmem 0x17b6648 32 2>&1",
    "busybox devmem 0x17b6649 8 0x00",
    "busybox devmem 0x17b6648 32 2>&1",
  ]);
});

test("guarded host devmem preparation skips unknown words and never writes an unverified address", async () => {
  const calls = [];
  const g = new RealGoggles();
  g.need = () => ({ sh: async cmd => {
    calls.push(cmd);
    if (cmd === SELINUX_QUERY) return { code: 1, out: "Permission denied\n" };
    return { code: 0, out: "0xdeadbeef\n" };
  } });
  assert.equal(await g.makePermissive(), false);
  assert.ok(calls.includes("busybox devmem 0x17b6648 32 2>&1"));
  assert.ok(calls.includes("busybox devmem 0x17e6888 32 2>&1"));
  assert.ok(!calls.some(cmd => / 8 0x00$/.test(cmd)), "no enforce byte was written");
});

test("N3 guarded devmem runs in dji_services and verifies the word there", async () => {
  const calls = [];
  let word = "0x01000100";
  const g = new RealGoggles();
  g.serviceCapture = async cmd => { calls.push("capture:" + cmd); return { out: word, err: "" }; };
  g.service = async cmd => { calls.push("service:" + cmd); word = "0x01000000"; };
  assert.equal(await g.makeN3Permissive(), true);
  assert.deepEqual(calls, [
    "capture:busybox devmem 0x17b6648 32",
    "service:busybox devmem 0x17b6649 8 0x00",
    "capture:busybox devmem 0x17b6648 32",
  ]);
});

test("N3 service capture keeps the lane command short and separates stdout from stderr", async () => {
  const g = new RealGoggles();
  let lane = "", adb = "";
  g.need = () => ({ usb: {}, sh: async cmd => {
    adb = cmd;
    return { code: 0, out: "0x01000100\n@@RAVEN_STDERR@@\nwarning\n" };
  } });
  g.n3Service = async (_usb, cmd) => { lane = cmd; return { reply: 0xe8 }; };
  assert.deepEqual(await g.serviceCapture("busybox devmem 0x17b6648 32"),
    { out: "0x01000100", err: "warning" });
  assert.ok(lane.length < 122, `lane command is ${lane.length} bytes`);
  assert.match(lane, /^busybox devmem 0x17b6648 32 >\/data\/dji\/\.rd[a-z0-9]+o 2>\/data\/dji\/\.rd[a-z0-9]+e$/);
  assert.match(adb, /@@RAVEN_STDERR@@/);
  assert.match(adb, /rm -f/);
});

test("N3 dji_services probe reports both rejected addresses and never writes blindly", async () => {
  const calls = [], logs = [];
  const g = new RealGoggles();
  g.serviceCapture = async cmd => { calls.push(cmd); return { out: "", err: "devmem: Permission denied" }; };
  g.service = async cmd => { throw new Error(`unexpected write: ${cmd}`); };
  assert.equal(await g.makeN3Permissive(s => logs.push(s)), false);
  assert.deepEqual(calls, ["busybox devmem 0x17b6648 32", "busybox devmem 0x17e6888 32"]);
  assert.ok(logs.every(s => /Permission denied/.test(s)));
});

test("N3 state is not ready without a root shell, and names the reason", async () => {
  const g = new RealGoggles();
  g.need = () => ({ usb: {}, sh: async cmd => {
    if (cmd === IDENTITY_QUERY) return { code: 0, out: N3_ID };
    if (cmd === SELINUX_QUERY) return { code: 0, out: "Enforcing\n" };
    if (cmd === SHELL_ID) return { code: 0, out: "uid=2000(shell)\n" };
    if (cmd === SHELL_CONTEXT) return { code: 0, out: "u:r:shell:s0\n" };
    return { code: 0, out: PROBE_OUT };
  } });
  const st = await g.state();
  assert.equal(st.ready, false);
  assert.match(st.readyReason, /root ADB shell/);
});

test("N3 state is not ready without the service lane", async () => {
  const g = new RealGoggles();
  g.need = () => ({ usb: undefined, sh: async cmd => {
    if (cmd === IDENTITY_QUERY) return { code: 0, out: N3_ID };
    if (cmd === SELINUX_QUERY) return { code: 1, out: "Permission denied\n" };
    if (cmd === SHELL_ID) return { code: 0, out: "uid=0(root) gid=0(root)\n" };
    if (cmd === SHELL_CONTEXT) return { code: 0, out: "u:r:su:s0\n" };
    return { code: 0, out: PROBE_OUT };
  } });
  const st = await g.state();
  assert.equal(st.ready, false);
  assert.match(st.readyReason, /service lane/);
});

test("run is blocked when the goggles are not ready, surfacing the reason and diagnostics", async () => {
  const g = new RealGoggles();
  g.state = async () => ({
    model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: false,
    readyReason: "RAVEN needs a root ADB shell on the N3 (u:r:su:s0).",
    mode: { route: "standalone" }, selinux: { mode: "Enforcing", code: 0, out: "Enforcing\n" },
  });
  await assert.rejects(
    g.run({ build: { id: "x" } }, { target: "ram", bootStart: false, log() {}, step() {}, progress() {} }),
    (e) => { assert.match(e.message, /root ADB shell/); assert.match(e.message, /SELinux: Enforcing/); return true; },
  );
});
