import type { Shell } from "./adb.ts";

export const SELINUX_QUERY = "getenforce 2>&1 || cat /sys/fs/selinux/enforce 2>&1";
export const N3_SETENFORCE = "setenforce 0 2>&1";
export const SHELL_ID = "id 2>&1";
export const SHELL_CONTEXT = "id -Z 2>&1";
interface CommandResult { code: number | null; out: string; error?: string }
export interface ServicePreparation {
  reply: number | null;
  error?: string;
  before: { mode: SelinuxCheck["mode"]; code: number | null; out: string };
}
export interface SelinuxCheck {
  mode: "Permissive" | "Enforcing" | "Disabled" | "unknown";
  code: number | null;
  out: string;
  error?: string;
  preparation?: CommandResult & {
    before: { mode: SelinuxCheck["mode"]; code: number | null; out: string };
    identity: CommandResult;
    context: CommandResult;
  };
  servicePreparation?: ServicePreparation;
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

/** Use the normal administrative command; only readback establishes success. */
export async function prepareN3Selinux(sh: (cmd: string) => Promise<Shell>): Promise<SelinuxCheck> {
  const before = await readSelinux(sh);
  const denied = before.mode === "unknown" && !before.error && before.code !== null && before.code >= 0
    && /permission denied/i.test(before.out);
  if (before.mode !== "Enforcing" && !denied) return before;
  const capture = async (cmd: string): Promise<CommandResult> => {
    try { return await sh(cmd); }
    catch (e) { return { code: null, out: "", error: e instanceof Error ? e.message : String(e) }; }
  };
  const identity = await capture(SHELL_ID);
  const context = await capture(SHELL_CONTEXT);
  const preparation = { ...await capture(N3_SETENFORCE), before, identity, context };
  return { ...await readSelinux(sh), preparation };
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
    ...(check.preparation ? [
      `N3 SELinux before preparation: ${check.preparation.before.mode}`,
      `Initial query exit code: ${check.preparation.before.code ?? "unavailable"}`,
      `Initial query output: ${check.preparation.before.out || "(empty)"}`,
      ...commandDetails("Shell identity", SHELL_ID, check.preparation.identity),
      ...commandDetails("Shell context", SHELL_CONTEXT, check.preparation.context),
      `Preparation command: ${N3_SETENFORCE}`,
      `Preparation exit code: ${check.preparation.code ?? "unavailable"}`,
      `Preparation output: ${check.preparation.out || "(empty)"}`,
      ...(check.preparation.error ? [`Preparation error: ${check.preparation.error}`] : []),
    ] : []),
    ...(check.servicePreparation ? [
      `N3 service preparation before: ${check.servicePreparation.before.mode}`,
      "N3 service preparation command: setenforce 0 (dji_services)",
      `N3 service reply: ${check.servicePreparation.reply === null ? "unavailable" : `0x${check.servicePreparation.reply.toString(16).padStart(2, "0")}`}`,
      ...(check.servicePreparation.error ? [`N3 service error: ${check.servicePreparation.error}`] : []),
    ] : []),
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
