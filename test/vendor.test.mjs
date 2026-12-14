import { test } from "node:test";
import assert from "node:assert/strict";
import { remountVendor, vendorMountMode, VENDOR_MOUNT_QUERY, REMOUNT_RW, REMOUNT_RO } from "../src/lib/vendor.ts";

const mounts = (opts) => `/dev/block/platform/soc/by-name/vendor /vendor ext4 ${opts} 0 0\n`;

test("vendorMountMode reads the mount flags from /proc/mounts", async () => {
  assert.equal(await vendorMountMode(async () => ({ code: 0, out: mounts("ro,seclabel,relatime") })), "ro");
  assert.equal(await vendorMountMode(async () => ({ code: 0, out: mounts("rw,seclabel,relatime") })), "rw");
  assert.equal(await vendorMountMode(async () => ({ code: 0, out: "" })), "unknown");
});

test("remountVendor verifies the new state through /proc/mounts, not the command exit", async () => {
  let mode = "ro";
  const sh = async (cmd) => {
    if (cmd === REMOUNT_RW) { mode = "rw"; return { code: 0, out: "" }; }
    if (cmd === REMOUNT_RO) { mode = "ro"; return { code: 0, out: "" }; }
    if (cmd === VENDOR_MOUNT_QUERY) return { code: 0, out: mounts(`${mode},seclabel,relatime`) };
    return { code: 0, out: "" };
  };
  assert.deepEqual(await remountVendor(sh, "rw"), { ok: true, mode: "rw", out: "", observed: "rw" });
  assert.deepEqual(await remountVendor(sh, "ro"), { ok: true, mode: "ro", out: "", observed: "ro" });
});

test("remountVendor fails when the read-back does not match the requested mode", async () => {
  // the mount command may 'succeed' while /vendor stays read-only (an SELinux denial, a busy fs):
  // success is only the verified read-back, never the command's exit.
  const sh = async (cmd) =>
    cmd === VENDOR_MOUNT_QUERY ? { code: 0, out: mounts("ro,seclabel") } : { code: 0, out: "mount: '/vendor' not user mountable\n" };
  const r = await remountVendor(sh, "rw");
  assert.equal(r.ok, false);
  assert.equal(r.observed, "ro");
  assert.match(r.out, /not user mountable/);
});
