import type { Shell } from "./adb.ts";

export const SELINUX_QUERY = "getenforce 2>&1 || cat /sys/fs/selinux/enforce 2>&1";
export const SHELL_ID = "id 2>&1";
export const SHELL_CONTEXT = "id -Z 2>&1";

interface CommandResult { code: number | null; out: string; error?: string }

export interface SelinuxCheck {
  mode: "Permissive" | "Enforcing" | "Disabled" | "unknown";
  code: number | null;
  out: string;
  error?: string;
  // Read-only diagnostics for the connected shell. The N3 installs under Enforcing through the
  // two-domain route (vendor.ts); it does not try to toggle SELinux, so nothing here changes state.
  identity?: CommandResult;
  context?: CommandResult;
}

/** Read-only observation. A denied or failed query cannot establish the mode. */
export async function readSelinux(sh: (cmd: string) => Promise<Shell>): Promise<SelinuxCheck> {
  try {
    const { code, out } = await sh(SELINUX_QUERY);
    // A successful fallback may follow an error from getenforce.
    const value = out.trim().split(/\r?\n/).pop()?.trim().toLowerCase();
    const mode = code !== 0 ? "unknown"
      : value === "permissive" || value === "0" ? "Permissive"
      : value === "enforcing" || value === "1" ? "Enforcing"
      : value === "disabled" ? "Disabled" : "unknown";
    return { mode, code, out };
  } catch (e) {
    return { mode: "unknown", code: null, out: "", error: e instanceof Error ? e.message : String(e) };
  }
}

/** Read SELinux and the connected shell's identity and context, for diagnostics only. On the N3 the
 *  root ADB shell is u:r:su:s0 and usually cannot even read the mode (getenforce is denied); that is
 *  expected and does not block the two-domain install, which never relies on a Permissive state. */
export async function observeSelinux(sh: (cmd: string) => Promise<Shell>): Promise<SelinuxCheck> {
  const capture = async (cmd: string): Promise<CommandResult> => {
    try { return await sh(cmd); }
    catch (e) { return { code: null, out: "", error: e instanceof Error ? e.message : String(e) }; }
  };
  const selinux = await readSelinux(sh);
  const identity = await capture(SHELL_ID);
  const context = await capture(SHELL_CONTEXT);
  return { ...selinux, identity, context };
}

/** True when the shell's context is a root domain that can open /vendor and reach dji_services:
 *  the N3's existing root ADB connection is u:r:su:s0. */
export function isRootContext(check: SelinuxCheck): boolean {
  const ctx = check.context?.out ?? "";
  const uid = check.identity?.out ?? "";
  return /:su:s0\b/.test(ctx) || /uid=0\(root\)/.test(uid) || /\bcontext=u:r:su:s0\b/.test(uid);
}

export function selinuxSummary(check?: SelinuxCheck): string {
  return check?.mode === "Enforcing" ? "SELinux reports Enforcing. Installation is blocked."
    : check?.mode === "Disabled" ? "SELinux reports Disabled, which this installer does not support. Installation is blocked."
    : "The SELinux check could not determine the mode. Installation is blocked. See diagnostics below.";
}

export function selinuxDetails(check: SelinuxCheck): string {
  return [
    `SELinux: ${check.mode}`,
    `Command: ${SELINUX_QUERY}`,
    `Exit code: ${check.code ?? "unavailable"}`,
    `Output: ${check.out || "(empty)"}`,
    ...(check.error ? [`Query error: ${check.error}`] : []),
    ...(check.identity ? commandDetails("Shell identity", SHELL_ID, check.identity) : []),
    ...(check.context ? commandDetails("Shell context", SHELL_CONTEXT, check.context) : []),
  ].join("\n");
}

function commandDetails(label: string, command: string, result: CommandResult): string[] {
  return [
    `${label} command: ${command}`,
    `${label} exit code: ${result.code ?? "unavailable"}`,
    `${label} output: ${result.out || "(empty)"}`,
    ...(result.error ? [`${label} error: ${result.error}`] : []),
  ];
}
