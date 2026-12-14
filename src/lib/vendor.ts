// The N3 two-domain install, under SELinux Enforcing.
//
// On the N3 (firmware 01.00.0900) the stock policy cannot be put Permissive from a connected ADB
// shell: setenforce is denied to u:r:su:s0, and the N3 has no G3-style devmem write of the kernel
// enforce word (see raven-analog/raven docs/SELINUX-TOGGLE.md). So RAVEN installs with SELinux left
// Enforcing, splitting the work across the two domains that are reachable:
//
//   1. u:r:su:s0 (the ADB shell)        remounts /vendor read-write
//   2. u:r:dji_services:s0 (the DUML     performs the /vendor writes that su:s0 is denied
//      service lane, usb-enable.ts)      (tgd commit / finalize / rollback / uninstall)
//   3. u:r:su:s0 (the ADB shell)        verifies the result and remounts /vendor read-only
//
// su:s0 may remount /vendor and read it, but SELinux denies it writes to the vendor_file type;
// dji_services is the one domain the stock policy lets write there (it is also the domain RAVEN's
// session runs in). Evidence level: orchestration host-tested; the on-device domain behaviour is
// reported by raven-analog research and not yet verified on Recked hardware.

import type { Shell } from "./adb.ts";

export const VENDOR = "/vendor";
export const REMOUNT_RW = `mount -o remount,rw ${VENDOR} 2>&1`;
export const REMOUNT_RO = `mount -o remount,ro ${VENDOR} 2>&1`;
// busybox-safe: the mount line for /vendor in /proc/mounts, whose 4th field starts "rw," or "ro,".
export const VENDOR_MOUNT_QUERY = `grep ' ${VENDOR} ' /proc/mounts 2>/dev/null | head -n1`;

export type MountMode = "rw" | "ro";

/** How /vendor is mounted now, from /proc/mounts; "unknown" when the line can't be read. */
export async function vendorMountMode(sh: (cmd: string) => Promise<Shell>): Promise<MountMode | "unknown"> {
  const { out } = await sh(VENDOR_MOUNT_QUERY);
  const opts = out.trim().split(/\s+/)[3] ?? "";
  const flags = opts.split(",");
  return flags.includes("rw") ? "rw" : flags.includes("ro") ? "ro" : "unknown";
}

export interface RemountResult { ok: boolean; mode: MountMode; out: string; observed: MountMode | "unknown" }

/** Remount /vendor from the ADB shell (u:r:su:s0) and verify the new state through /proc/mounts.
 *  Success is only the verified read-back, never the mount command's exit code alone. */
export async function remountVendor(sh: (cmd: string) => Promise<Shell>, mode: MountMode): Promise<RemountResult> {
  const { out } = await sh(mode === "rw" ? REMOUNT_RW : REMOUNT_RO);
  const observed = await vendorMountMode(sh);
  return { ok: observed === mode, mode, out: out.trim(), observed };
}
