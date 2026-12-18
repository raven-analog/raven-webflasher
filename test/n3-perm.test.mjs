// The N3 permanent install: device scripts, state detection, two-domain install/update/uninstall.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { RealGoggles } from "../src/lib/goggles.ts";
import {
  N3_PERM, N3_BOOT_TRIGGER_CMD, N3_CACHE_CMD, n3FlatPath, n3BootRc, n3BootScript,
  n3BootMainScript, n3InstallFlatScript, n3StopScript, n3StartScript, n3RunViewScript,
  n3RestoreUiScript, n3ArmCacheScript, n3DisarmBootScript,
} from "../src/lib/n3-scripts.ts";
import { IDENTITY_QUERY } from "../src/lib/models.ts";
import { REMOUNT_RW, REMOUNT_RO, VENDOR_MOUNT_QUERY } from "../src/lib/vendor.ts";

const N3_ID = "e3t_zv300\ne3t_zv300\n29024\n\n";
const PROBE_OUT = "@@RAVEN_OFF\n@@TG_OFF\n@@USB\nnormal\n@@PRELOAD\n@@PROGRAMS\n@@BOOTCMD\n@@END";

function pkgFile(path, label, text = path) {
  const data = new TextEncoder().encode(text);
  return { path, mode: label === "exec" ? 0o755 : 0o644, label, sha256: "a".repeat(64), size: data.length, data };
}
function n3PermPackage() {
  const files = [
    pkgFile("mods/twotoz_analog/bin/analog_view", "exec"),
    pkgFile("mods/twotoz_analog/bin/rk_analogd", "exec"),
    pkgFile("mods/twotoz_analog/twotoz_analog.so", "lib"),
    pkgFile("mods/twotoz_analog/assets/raven_logo.rgba", "file"),
    pkgFile("lib/ui/body.tgf", "file"),
    pkgFile("bin/tgd", "exec"),
  ];
  const index = [
    "raven-index 1", "version 0.1.07", "id fbe297e7", "sdk 1",
    ...files.map((f) => `file ${f.path} 0${f.mode.toString(8)} ${f.label} ${f.sha256} ${f.size}`), "",
  ].join("\n");
  return { index, version: "0.1.07", id: "fbe297e7", dir: "v0.1.07-fbe297e7", files };
}

test("flat vendor paths map index paths under /vendor/raven_", () => {
  assert.equal(n3FlatPath("mods/twotoz_analog/bin/analog_view"), "/vendor/raven_mods_twotoz_analog_bin_analog_view");
  assert.equal(n3FlatPath("core/display.so"), "/vendor/raven_core_display.so");
});

test("boot chain scripts: ctl.loadrc rc, bootstrap, hidden UI and retries", () => {
  assert.equal(N3_PERM.bootRc, "/vendor/raven_boot.rc");
  assert.equal(N3_PERM.bootstrapSo, "/vendor/raven_bootstrap.so");
  assert.ok(N3_BOOT_TRIGGER_CMD.includes("ctl.loadrc /vendor/raven_boot.rc"));
  assert.ok(N3_BOOT_TRIGGER_CMD.includes("setprop dji.raven.boot 1"));
  assert.ok(N3_BOOT_TRIGGER_CMD.endsWith(": upgrade_test"));
  assert.ok(N3_BOOT_TRIGGER_CMD.length < 200);
  const rc = n3BootRc();
  assert.match(rc, /on property:dji\.raven\.boot=1\n    start raven_boot/);
  assert.match(rc, /service raven_boot \/system\/bin\/dji_glasses/);
  assert.match(rc, /setenv LD_PRELOAD \/vendor\/raven_bootstrap\.so/);
  assert.match(rc, /setenv RAVEN_N3_BOOT 1/);
  assert.match(rc, /setenv RAVEN_BOOT_MODE boot/);
  const main = n3BootMainScript();
  assert.match(main, /PATH=\/system\/bin:\/system\/xbin/);
  assert.match(main, /while \[ \$attempt -le 5 \]/);
  assert.match(main, /sleep 120/);
  assert.match(main, /l1c\.cfg/);
  assert.match(main, /arm_cache\.sh/);
  assert.ok(main.includes("/data/raven/run_view.sh"));
  const view = n3RunViewScript();
  assert.match(view, /\/vendor\/raven_mods_twotoz_analog_bin_analog_view/);
  assert.match(view, /restore_ui\.sh/);
  assert.match(n3RestoreUiScript(), /pkill -9 -x dji_glasses/);
  assert.match(n3RestoreUiScript(), /setprop ctl\.start dji_glasses/);
  const arm = n3ArmCacheScript();
  assert.ok(arm.includes(N3_BOOT_TRIGGER_CMD));
  assert.match(arm, /value:0x%x/);
  assert.match(arm, /refusing to overwrite foreign trigger/);
  assert.match(arm, /\/data\/raven\/cache_boot\.sh/);
  assert.match(arm, /\/vendor\/raven_boot\.rc/);
  const disarm = n3DisarmBootScript();
  assert.match(disarm, /left foreign trigger untouched/);
  assert.ok(disarm.includes("/cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD"));
  assert.match(disarm, /sys_perf\/\*\/ktop\.log\.777770\*/);
  assert.match(n3StartScript(), /boot_main\.sh/);
  assert.match(n3StopScript(), /stop\.req/);
  assert.match(n3StopScript(), /stop\.done/);
  const legacy = n3BootScript();
  assert.match(legacy, /boot_hook/);
  assert.match(legacy, /boot_main\.sh/);
  const flat = n3InstallFlatScript();
  assert.match(flat, /case "\$label" in exec\|lib\)/);
  assert.match(flat, /mv "\$tmp" "\$dst"/);
  assert.match(flat, /chmod "\$mode" "\$dst"/);
  assert.ok(N3_CACHE_CMD.includes("/data/raven/cache_boot.sh"));
});

test("N3 state reports a persistent install, boot start and running view", async () => {
  const g = new RealGoggles();
  g.need = () => ({ usb: {}, sh: async (cmd) => {
    if (cmd === IDENTITY_QUERY) return { code: 0, out: N3_ID };
    if (cmd.includes("getenforce")) return { code: 1, out: "Permission denied\n" };
    if (cmd === "id 2>&1" || cmd === "id -Z 2>&1") return { code: 0, out: cmd === "id 2>&1" ? "uid=0(root) gid=0(root)\n" : "u:r:su:s0\n" };
    if (cmd.includes("@@RAVEN_ON")) return { code: 0, out: PROBE_OUT };
    if (cmd.includes("pidof analog_view")) return { code: 0, out: "" };
    if (cmd.includes("/data/raven/current/index")) return { code: 0, out: "perm\nversion 0.1.07\nid fbe297e7\n" };
    if (cmd.includes("/data/raven/state/boot_hook")) return { code: 0, out: "armed\n" };
    if (cmd.includes("/data/raven/run/twotoz_analog/view.status")) return { code: 0, out: "state=presenting\nmsg=ok\n" };
    return { code: 0, out: "" };
  } });
  const st = await g.state();
  assert.equal(st.model, "N3");
  assert.equal(st.raven, "0.1.07");
  assert.equal(st.dir, "v0.1.07-fbe297e7");
  assert.equal(st.ram, false);
  assert.equal(st.running, true);
  assert.equal(st.bootStart, true);
  assert.equal(st.bootStartPossible, true);
  assert.equal(st.mode.route, "standalone");
});

function fakeN3Device() {
  const shCalls = [], pushed = [];
  const files = new Map();
  let mount = "ro";
  const sh = async (cmd) => {
    shCalls.push(cmd);
    if (cmd === REMOUNT_RW) { mount = "rw"; return { code: 0, out: "" }; }
    if (cmd === REMOUNT_RO) { mount = "ro"; return { code: 0, out: "" }; }
    if (cmd === VENDOR_MOUNT_QUERY) return { code: 0, out: `/dev/block/vendor /vendor ext4 ${mount},seclabel 0 0\n` };
    if (cmd.includes("getprop ro.build.display.id")) return { code: 0, out: "e3t_zv300-userdebug 9 PD1A.180720.031 29024 test-keys\n" };
    if (cmd.includes("pidof analog_view")) return { code: 0, out: "" };
    let m = cmd.match(/^if \[ -f '([^']+)' \]; then echo __yes; cat '[^']+' 2>\/dev\/null; fi$/);
    if (m) return { code: 0, out: files.has(m[1]) ? `__yes\n${files.get(m[1])}` : "" };
    m = cmd.match(/^cat '([^']+)' 2>\/dev\/null$/);
    if (m) return { code: 0, out: files.get(m[1]) ?? "" };
    m = cmd.match(/^rm -f '([^']+)'$/);
    if (m) { files.delete(m[1]); return { code: 0, out: "" }; }
    return { code: 0, out: "" };
  };
  const push = async (path, data, mode) => { pushed.push({ path, size: data?.length ?? 0, mode, data }); };
  return { sh, push, shCalls, pushed, files };
}

function serviceFiles(dev, cmd) {
  if (cmd.includes("arm_cache.sh")) dev.files.set("/data/raven/log/arm_cache.log", "armed trigger len=106\n");
  if (cmd.includes("disarm_boot.sh")) dev.files.set("/data/raven/log/disarm.log", "Fri Dec 18 00:00:00 GMT 2026 disarmed\n");
}

const bundle = {
  build: {
    id: "test", model: "N3", firmware: ["01.00.0900"], standalone: {},
    mod_version: "0.1.07", profile: "n3_0900",
  },
  zip: new Uint8Array(),
};

test("N3 permanent install stages the tree, copies flat vendor files and arms boot start", async () => {
  const g = new RealGoggles();
  const dev = fakeN3Device();
  const pkg = n3PermPackage();
  const service = [], steps = [], logs = [], flat = [];
  g.pkgs.set("test", pkg);
  g.need = () => ({ usb: {}, sh: dev.sh, push: dev.push });
  g.state = async () => ({ model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true, mode: { route: "standalone" } });
  let bootAssets = false;
  g.n3EnsureHideHelper = async () => {};
  g.n3EnsureBootAssets = async () => { bootAssets = true; };
  g.n3RunInstallFlat = async (src, expect) => { flat.push([src, expect?.map((f) => f.path)]); };
  g.n3Service = async (cmd) => {
    service.push(cmd);
    serviceFiles(dev, cmd);
    return { reply: 0 };
  };
  g.n3PermStop = async () => {};
  g.n3Stop = async () => {};
  g.n3WaitPermUp = async () => true;
  const res = await g.run(bundle, {
    target: "vendor", bootStart: true, log: (s) => logs.push(s), step: (s) => steps.push(s), progress() {},
  });
  assert.equal(res.ok, true);
  assert.equal(res.dir, "v0.1.07-fbe297e7");
  assert.deepEqual(steps.slice(0, 1), ["check"]);
  assert.ok(steps.includes("prepare") && steps.includes("upload") && steps.includes("commit") && steps.includes("start") && steps.includes("health") && steps.includes("finish"));
  assert.ok(dev.pushed.some((p) => p.path === "/data/raven/current.new/mods/twotoz_analog/bin/analog_view"));
  assert.ok(dev.pushed.some((p) => p.path === "/data/raven/current.new/index"));
  assert.ok(dev.pushed.some((p) => p.path === "/data/raven/current.new/mods/twotoz_analog/assets/raven_logo.rgba"));
  assert.ok(dev.pushed.some((p) => p.path === "/data/raven/boot_main.sh"));
  assert.ok(dev.pushed.some((p) => p.path === "/data/raven/install_flat.sh"));
  assert.ok(dev.pushed.some((p) => p.path === "/data/dji/raven_hidden_ui.sh"));
  assert.ok(dev.pushed.some((p) => p.path === "/data/raven/state/build"));
  assert.equal(bootAssets, true);
  assert.deepEqual(flat, [["/data/raven/current.new", ["mods/twotoz_analog/bin/analog_view", "mods/twotoz_analog/bin/rk_analogd", "mods/twotoz_analog/twotoz_analog.so", "bin/tgd"]]]);
  assert.ok(dev.shCalls.some((c) => c.includes("mv '/data/raven/current.new' '/data/raven/current'")));
  assert.ok(service.some((c) => c === "sh /data/raven/start.sh"));
  assert.ok(service.some((c) => /arm_cache\.sh/.test(c)));
  assert.ok(dev.shCalls.some((c) => c.includes("/data/raven/state/boot_hook")));
  // /vendor is remounted read-write for the copy and read-only afterwards
  const rw = dev.shCalls.indexOf(REMOUNT_RW);
  const ro = dev.shCalls.lastIndexOf(REMOUNT_RO);
  assert.ok(rw >= 0 && ro > rw);
});

test("N3 permanent install disarms boot start when the checkbox is off", async () => {
  const g = new RealGoggles();
  const dev = fakeN3Device();
  const pkg = n3PermPackage();
  const service = [];
  g.pkgs.set("test", pkg);
  g.need = () => ({ usb: {}, sh: dev.sh, push: dev.push });
  g.state = async () => ({ model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true, mode: { route: "standalone" } });
  g.n3EnsureHideHelper = async () => {};
  g.n3EnsureBootAssets = async () => {};
  g.n3RunInstallFlat = async () => {};
  g.n3Service = async (cmd) => { service.push(cmd); serviceFiles(dev, cmd); return { reply: 0 }; };
  g.n3PermStop = async () => {};
  g.n3Stop = async () => {};
  g.n3WaitPermUp = async () => true;
  const res = await g.run(bundle, { target: "vendor", bootStart: false, log() {}, step() {}, progress() {} });
  assert.equal(res.ok, true);
  assert.ok(service.some((c) => /disarm_boot\.sh/.test(c)));
  assert.ok(dev.shCalls.some((c) => /rm -f .*boot_hook/.test(c)));
});

test("N3 permanent uninstall removes flat vendor files and boot hooks; keeps channels unless purge", async () => {
  for (const purge of [false, true]) {
    const g = new RealGoggles();
    const dev = fakeN3Device();
    const service = [], logs = [];
    g.need = () => ({ usb: {}, sh: dev.sh, push: dev.push });
    g.requireReady = async () => ({ model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true, mode: { route: "standalone" } });
    g.n3PermInfo = async () => ({ installed: true, version: "0.1.07", id: "fbe297e7", dir: "v0.1.07-fbe297e7" });
    g.n3PermStop = async (log) => { service.push("STOP_PERM"); };
    g.n3Stop = async () => { service.push("STOP_RAM"); };
    g.n3Service = async (cmd) => { service.push(cmd); serviceFiles(dev, cmd); return { reply: 0 }; };
    await g.uninstall(purge, (s) => logs.push(s));
    assert.ok(service.includes("STOP_PERM"));
    assert.ok(service.some((c) => c.startsWith("rm -f /vendor/raven_*")));
    assert.ok(service.some((c) => /disarm_boot\.sh/.test(c)));
    assert.ok(dev.shCalls.some((c) => c.includes(REMOUNT_RW)) && dev.shCalls.some((c) => c.includes(REMOUNT_RO)));
    const rm = dev.shCalls.find((c) => c.startsWith("rm -rf "));
    assert.ok(rm);
    if (purge) {
      assert.match(rm, /\/data\/raven/);
      assert.ok(!rm.includes("/data/raven/config"));
    } else {
      assert.ok(rm.includes("'/data/raven/current'"));
      assert.ok(rm.includes("'/data/raven/state'"));
      assert.ok(!rm.includes("'/data/raven/config'"));
      assert.ok(!rm.includes("'/data/raven/data'"));
    }
    assert.ok(logs.some((l) => /stock UI is running/.test(l)));
  }
});

test("N3 setBootStart arms/disarms via the device scripts", async () => {
  const g = new RealGoggles();
  const dev = fakeN3Device();
  const service = [];
  g.need = () => ({ usb: {}, sh: dev.sh, push: dev.push });
  g.requireReady = async () => ({ model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true, mode: { route: "standalone" } });
  g.n3PermInfo = async () => ({ installed: true, version: "0.1.07", dir: "v0.1.07-fbe297e7" });
  g.n3Service = async (cmd) => {
    service.push(cmd);
    serviceFiles(dev, cmd);
    return { reply: 0 };
  };
  await g.setBootStart(true);
  assert.ok(service.some((c) => /arm_cache\.sh/.test(c)));
  assert.ok(dev.shCalls.some((c) => c.includes("/data/raven/state/boot_hook")));
  await g.setBootStart(false);
  assert.ok(service.some((c) => /disarm_boot\.sh/.test(c)));
  assert.ok(dev.shCalls.some((c) => /rm -f .*boot_hook/.test(c)));
});

test("N3 permanent install rolls back to the previous version when health fails", async () => {
  const g = new RealGoggles();
  const dev = fakeN3Device();
  const pkg = n3PermPackage();
  const service = [], flat = [], restore = [], logs = [];
  g.pkgs.set("test", pkg);
  g.need = () => ({ usb: {}, sh: dev.sh, push: dev.push });
  g.state = async () => ({ model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true, mode: { route: "standalone" } });
  g.n3PermInfo = async () => ({ installed: true, version: "0.1.06", id: "0123abcd", dir: "v0.1.06-0123abcd" });
  g.n3BootArmed = async () => true;
  g.n3EnsureHideHelper = async () => {};
  g.n3EnsureBootAssets = async () => {};
  g.n3RunInstallFlat = async (src, expect) => { flat.push([src, expect?.length ?? null]); };
  g.n3Service = async (cmd) => { service.push(cmd); return { reply: 0 }; };
  g.n3PermStop = async () => {};
  g.n3Stop = async () => {};
  g.n3ArmBoot = async (on) => { service.push(`ARM:${on}`); };
  g.n3WaitPermUp = async (log) => { log("simulated failure"); return false; };
  g.n3RestorePrev = async (armed, log) => { restore.push(armed); log("restored previous"); };
  const res = await g.run(bundle, { target: "vendor", bootStart: true, log: (s) => logs.push(s), step() {}, progress() {} });
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(res.error, "analog_view did not come up (see the log)");
  assert.deepEqual(flat[0], ["/data/raven/current.new", 4]);
  assert.ok(service.includes("ARM:false"), "old boot start is disarmed before replacing files");
  assert.ok(!service.includes("ARM:true"), "the new boot start is not armed before a healthy start");
  assert.deepEqual(restore, [true]);
  assert.ok(logs.some((l) => /restored previous/.test(l)));
});

test("N3 flat write failure restores the previous flat payload and leaves /vendor read-only", async () => {
  const g = new RealGoggles();
  const dev = fakeN3Device();
  const pkg = n3PermPackage();
  const flat = [];
  g.pkgs.set("test", pkg);
  g.need = () => ({ usb: {}, sh: dev.sh, push: dev.push });
  g.state = async () => ({ model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true, mode: { route: "standalone" } });
  g.n3PermInfo = async () => ({ installed: true, version: "0.1.06", id: "0123abcd", dir: "v0.1.06-0123abcd" });
  g.n3BootArmed = async () => false;
  g.n3EnsureHideHelper = async () => {};
  g.n3EnsureBootAssets = async () => {};
  g.n3RunInstallFlat = async (src, expect) => {
    flat.push([src, expect?.length ?? null]);
    if (src.endsWith(".new")) throw new Error("simulated copy failure");
  };
  g.n3Service = async (cmd) => { serviceFiles(dev, cmd); return { reply: 0 }; };
  g.n3PermStop = async () => {};
  g.n3Stop = async () => {};
  await assert.rejects(g.run(bundle, { target: "vendor", bootStart: false, log() {}, step() {}, progress() {} }), /simulated copy failure/);
  assert.deepEqual(flat, [["/data/raven/current.new", 4], ["/data/raven/current", null]]);
  assert.ok(dev.shCalls.includes(REMOUNT_RW));
  assert.equal(dev.shCalls.at(-1) === REMOUNT_RO || dev.shCalls.lastIndexOf(REMOUNT_RO) > dev.shCalls.indexOf(REMOUNT_RW), true);
});


test("N3 boot assets are copied flat once and verified; foreign arm refusal leaves boot_hook off", async () => {
  const oldFetch = globalThis.fetch;
  const fake = new Uint8Array([0x7f, 0x45, 0x4c, 0x46]);
  globalThis.fetch = (async () => new Response(fake)) ;
  try {
    const g = new RealGoggles();
    const dev = fakeN3Device();
    const hashes = new Map();
    const service = [];
    g.need = () => ({ usb: {}, sh: dev.sh, push: dev.push });
    g.n3FileHash = async (path) => hashes.get(path) ?? "";
    const sha = (data) => createHash("sha256").update(Buffer.from(data)).digest("hex") + ":" + data.length;
    g.n3Service = async (cmd) => {
      service.push(cmd);
      if (cmd.includes(".raven_bootstrap_stage")) {
        const staged = dev.pushed.find((p) => p.path === "/data/dji/.raven_bootstrap_stage");
        hashes.set("/vendor/raven_bootstrap.so", sha(staged.data));
      }
      if (cmd.includes(".raven_boot_rc_stage")) {
        const staged = dev.pushed.find((p) => p.path === "/data/dji/.raven_boot_rc_stage");
        hashes.set("/vendor/raven_boot.rc", sha(staged.data));
      }
      return { reply: 0 };
    };
    await g.n3EnsureBootAssets(() => {});
    assert.ok(dev.pushed.some((p) => p.path === "/data/dji/.raven_bootstrap_stage"));
    assert.ok(dev.pushed.some((p) => p.path === "/data/dji/.raven_boot_rc_stage"));
    assert.equal(service.length, 2);
    assert.ok(dev.shCalls.includes(REMOUNT_RW) && dev.shCalls.includes(REMOUNT_RO));
    const pushes = dev.pushed.length, calls = service.length, shCount = dev.shCalls.length;
    await g.n3EnsureBootAssets(() => {});
    assert.equal(dev.pushed.length, pushes, "already-installed boot assets are not pushed again");
    assert.equal(service.length, calls, "already-installed boot assets are not rewritten");
    assert.equal(dev.shCalls.length, shCount, "no remount when hashes match");

    // A foreign /cache trigger: arm_caches refuses; boot_hook must not be created.
    const dev2 = fakeN3Device();
    g.n3FileHash = async () => "";
    g.need = () => ({ usb: {}, sh: dev2.sh, push: dev2.push });
    g.n3Service = async (cmd) => {
      if (cmd.includes("arm_cache.sh")) dev2.files.set("/data/raven/log/arm_cache.log", "refusing to overwrite foreign trigger: /system/bin/setprop ctl.loadrc /vendor/tg_boot.rc\n");
      return { reply: 0 };
    };
    await assert.rejects(g.n3ArmBoot(true), /foreign \/cache\/upgrade_test boot command/);
    assert.ok(!dev2.shCalls.some((c) => c.includes("boot_hook")), "boot_hook is not marked when arming was refused");
  } finally {
    globalThis.fetch = oldFetch;
  }
});


test("N3 rollback re-arms the trigger only when the previous version was armed", async () => {
  for (const prevArmed of [false, true]) {
    const g = new RealGoggles();
    const dev = fakeN3Device();
    const armed = [];
    g.need = () => ({ usb: {}, sh: dev.sh, push: dev.push });
    g.n3PermStop = async () => {};
    g.n3PermInfo = async () => ({ installed: true, version: "0.1.06", dir: "v0.1.06-0123abcd" });
    g.n3VendorRw = async (_log, fn) => { await fn(); };
    g.n3RunInstallFlat = async () => {};
    g.n3ArmBoot = async (on) => { armed.push(on); };
    await g.n3RestorePrev(prevArmed, () => {});
    assert.deepEqual(armed, prevArmed ? [true] : [], "rollback leaves boot start off unless the previous version had it on");
  }
});

test("N3 uninstall aborts before deleting files if the trigger cannot be disarmed", async () => {
  const g = new RealGoggles();
  const dev = fakeN3Device();
  g.need = () => ({ usb: {}, sh: dev.sh, push: dev.push });
  g.requireReady = async () => ({ model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true, mode: { route: "standalone" } });
  g.n3PermInfo = async () => ({ installed: true, version: "0.1.07", dir: "v0.1.07-fbe297e7" });
  g.n3PermStop = async () => {};
  g.n3Stop = async () => {};
  g.n3ArmBoot = async () => { throw new Error("service lane busy"); };
  await assert.rejects(g.uninstall(false, () => {}), /service lane busy/);
  assert.ok(!dev.shCalls.some((c) => c.startsWith("rm -rf ")), "no /data or flat files are removed when disarm fails");
  assert.ok(!dev.shCalls.includes(REMOUNT_RW), "/vendor is not touched when disarm fails");
});

test("N3 RAM-only uninstall still disarms a leftover Raven trigger when scripts remain", async () => {
  const g = new RealGoggles();
  const dev = fakeN3Device();
  const armed = [], stops = [];
  g.need = () => ({ usb: { fake: true }, sh: dev.sh, push: dev.push });
  g.requireReady = async () => ({ model: "N3", firmware: "01.00.0900", firmwareOk: true, ready: true, mode: { route: "standalone" } });
  g.n3PermInfo = async () => ({ installed: false });
  g.n3ArmBoot = async (on) => { armed.push(on); };
  g.n3Stop = async () => { stops.push(true); };
  // fake device: disarm script exists
  const origSh = dev.sh;
  g.need = () => ({ usb: { fake: true }, sh: async (cmd) => {
    if (cmd.includes("disarm_boot.sh") && cmd.includes("[ -f")) return { code: 0, out: "yes\n" };
    return origSh(cmd);
  }, push: dev.push });
  await g.uninstall(false, () => {});
  assert.deepEqual(armed, [false]);
  assert.deepEqual(stops, [true]);
});
