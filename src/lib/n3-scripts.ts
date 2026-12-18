// Device-side scripts and paths for the permanent Goggles N3 install.
//
// The N3 keeps SELinux Enforcing: the executables and shared libraries live as flat
// /vendor/raven_* files (vendor_file, executable by u:r:dji_services:s0), while assets and
// mutable state stay under /data/raven. Boot start uses the stock upgrade_test saved-command
// hook (u:r:start_dji_system:s0): it loads /vendor/raven_boot.rc with ctl.loadrc and starts the
// `raven_boot` init service. That service runs the stock dji_services_exec binary
// /system/bin/dji_glasses with LD_PRELOAD=/vendor/raven_bootstrap.so; the bootstrap reads the
// Raven mode and execl()s /data/raven/boot_main.sh, so boot_main runs in u:r:dji_services:s0.
// boot_main hides the stock GUI with n3_hide_gui.so, loads the Sparrow2 hook through
// analog_view and starts the flat Vendor viewer. Nothing in /system is touched and /vendor is
// left read-only. Legacy sys_perf hook cleanup is kept in disarm_boot.sh for older installs.
//
// The stock receiver boots digital, so the Sparrow2 hook (RAM only) must be reloaded on every
// cold boot: boot_main clears the cached hook state and analog_view loads it again. The first
// tune after a cold boot can fail (-5); boot_main retries.

export const N3_PERM = {
  root: "/data/raven/current",
  rootNew: "/data/raven/current.new",
  rootPrev: "/data/raven/current.prev",
  dataRoot: "/data/raven",
  state: "/data/raven/state",
  build: "/data/raven/state/build",
  version: "/data/raven/state/version",
  bootHook: "/data/raven/state/boot_hook",
  disabled: "/data/raven/state/disabled",
  log: "/data/raven/log",
  run: "/data/raven/run",
  ipc: "/data/raven/run/raven-analog",
  view: "/data/raven/run/twotoz_analog",
  viewStatus: "/data/raven/run/twotoz_analog/view.status",
  analogStatus: "/data/raven/run/raven-analog/analog.status",
  bootStatus: "/data/raven/run/boot.status",
  bootDone: "/data/raven/run/boot.done",
  bootLock: "/data/raven/run/boot.lock",
  bootActive: "/data/raven/run/boot.active",
  viewExit: "/data/raven/run/view.exit",
  stopReq: "/data/raven/run/twotoz_analog/stop.req",
  index: "/data/raven/current/index",
  flatPrefix: "/vendor/raven_",
  hideSo: "/vendor/n3_hide_gui.so",
  bootRc: "/vendor/raven_boot.rc",
  bootstrapSo: "/vendor/raven_bootstrap.so",
  hiddenScript: "/data/dji/raven_hidden_ui.sh",
  hiddenDemote: "/data/dji/raven_hidden_ui_demote.sh",
  hiddenLock: "/data/dji/raven_hidden_ui.lock",
  hideLog: "/data/dji/hide_gui.log",
  bootScript: "/data/raven/boot.sh",
  bootMain: "/data/raven/boot_main.sh",
  cacheBoot: "/data/raven/cache_boot.sh",
  startScript: "/data/raven/start.sh",
  stopScript: "/data/raven/stop.sh",
  armScript: "/data/raven/arm_cache.sh",
  disarmScript: "/data/raven/disarm_boot.sh",
  runView: "/data/raven/run_view.sh",
  restoreUi: "/data/raven/restore_ui.sh",
  installFlat: "/data/raven/install_flat.sh",
  cacheDir: "/cache/upgrade_test",
  cacheInfo: "/cache/upgrade_test/upgrade_info",
  cacheCmd: "/cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD",
  sysPerf: "/blackbox/system/sys_perf",
} as const;

/** The flat /vendor path of a package executable/library ("mods/a/bin/b" -> "/vendor/raven_mods_a_bin_b"). */
export function n3FlatPath(rel: string): string {
  return N3_PERM.flatPrefix + rel.replace(/\//g, "_");
}

/** Legacy command from the sys_perf-hook boot chain, kept so arm/disarm can recognise and
 *  migrate an older Raven trigger. */
export const N3_CACHE_CMD = `/system/bin/sh ${N3_PERM.cacheBoot} # upgrade_test`;

/** The command saved into the stock upgrade_test slot. `ctl.loadrc` parses the flat vendor rc
 *  synchronously, then `dji.raven.boot=1` starts the `raven_boot` init service; the trailing
 *  `: upgrade_test` satisfies the stock loader's strstr(cmd, "upgrade_test") guard. */
export const N3_BOOT_TRIGGER_CMD =
  `/system/bin/setprop ctl.loadrc ${N3_PERM.bootRc}; /system/bin/setprop dji.raven.boot 1; : upgrade_test`;

/** Fixed rc loaded into init via ctl.loadrc. It runs the stock dji_services_exec binary
 *  /system/bin/dji_glasses so init's existing transition puts the process in dji_services; the
 *  preloaded bootstrap then execs boot_main.sh in the same domain. */
export function n3BootRc(): string {
  return [
    "# Raven N3 boot start for Goggles N3 (fw 01.00.0900, SELinux enforcing).",
    "# Loaded into init via ctl.loadrc from the stock upgrade_test saved command.",
    "on property:dji.raven.boot=1",
    "    start raven_boot",
    "",
    "on property:dji.raven.ping=1",
    "    setprop dji.raven.pong raven",
    "",
    "service raven_boot /system/bin/dji_glasses",
    "    user root",
    "    group root system input",
    "    disabled",
    "    oneshot",
    `    setenv LD_PRELOAD ${N3_PERM.bootstrapSo}`,
    "    setenv RAVEN_N3_BOOT 1",
    "    setenv RAVEN_BOOT_MODE boot",
    "",
  ].join("\n");
}

/** Hidden stock-UI launcher. It hides the DJI GUI plane with n3_hide_gui.so and keeps the hidden
 *  dji_glasses process alive outside init: it creates the omc_keys (5D joystick) uinput device the
 *  RAVEN menu reads. The thread-demotion pass is started in the background so a slow cold boot
 *  does not block analog_view startup. */
export function n3HiddenUiScript(): string {
  return [
    "#!/system/bin/sh",
    `LOCK=${N3_PERM.hiddenLock}`,
    "if [ -d \"$LOCK\" ]; then",
    "  old=$(cat \"$LOCK/pid\" 2>/dev/null)",
    "  if [ -n \"$old\" ] && [ -r \"/proc/$old/cmdline\" ] && grep -q raven_hidden_ui \"/proc/$old/cmdline\" 2>/dev/null; then exit 0; fi",
    "  rm -rf \"$LOCK\"",
    "fi",
    "mkdir -p \"$LOCK\" || exit 0",
    "echo $$ > \"$LOCK/pid\"",
    "trap 'rm -rf \"$LOCK\"' EXIT INT TERM HUP",
    `rm -f ${N3_PERM.hideLog}`,
    "setprop dji.glasses_service 0",
    "sleep 1",
    "killall -9 dji_glasses 2>/dev/null",
    "sleep 1",
    `setsid /system/bin/sh -c 'exec env LD_PRELOAD=${N3_PERM.hideSo} /system/bin/nice -n 19 /system/bin/dji_glasses -g -f' </dev/null >/dev/null 2>&1 &`,
    "i=0",
    "while [ $i -lt 400 ]; do",
    `  grep -q '^hide plane' ${N3_PERM.hideLog} 2>/dev/null && break`,
    "  sleep 0.2",
    "  i=$((i+1))",
    "done",
    `if ! grep -q '^hide plane' ${N3_PERM.hideLog} 2>/dev/null; then`,
    "  killall -9 dji_glasses 2>/dev/null",
    `  echo 'hide failed' >> ${N3_PERM.hideLog}`,
    "  setprop dji.glasses_service 1; setprop ctl.start dji_glasses",
    `  echo done >> ${N3_PERM.hideLog}`,
    "  sync",
    "  exit 1",
    "fi",
    `setsid /system/bin/sh ${N3_PERM.hiddenDemote} </dev/null >/dev/null 2>&1 &`,
    `echo done >> ${N3_PERM.hideLog}`,
    "sync",
    "",
  ].join("\n");
}

/** Demote the hidden stock UI threads to SCHED_OTHER so its SCHED_RR UI/timer threads cannot
 *  preempt the receiver's SCHED_FIFO threads. Runs in the background after the hide. */
export function n3HiddenUiDemoteScript(): string {
  return [
    "#!/system/bin/sh",
    "for p in $(pidof dji_glasses 2>/dev/null); do",
    "  for t in /proc/$p/task/*; do",
    "    [ -d \"$t\" ] || continue",
    "    tid=${t##*/}",
    "    chrt -o -p \"$tid\" 0 >/dev/null 2>&1",
    "  done",
    "done",
    "",
  ].join("\n");
}

/** Early boot re-armer: runs at ~9 s in u:r:start_dji_system:s0 from the stock upgrade_test
 *  saved-command loader. It re-arms the one-shot trigger and the sys_perf compressor hooks. */
export function n3CacheBootScript(): string {
  return [
    "#!/system/bin/sh",
    "LOG=/data/raven/log/boot.log",
    `[ -f ${N3_PERM.disabled} ] && exit 0`,
    `[ -f ${N3_PERM.bootHook} ] || exit 0`,
    "mkdir -p /data/raven/log /data/raven/run /cache/upgrade_test 2>/dev/null",
    `[ -f ${N3_PERM.index} ] || exit 0`,
    "build=$(getprop ro.build.display.id)",
    `if [ -f ${N3_PERM.build} ] && [ "$build" != "$(cat ${N3_PERM.build} 2>/dev/null)" ]; then`,
    `  echo "$(date) cache_boot: build mismatch ($build)" >> "$LOG"`,
    "  exit 0",
    "fi",
    `cmd="${N3_CACHE_CMD}"`,
    "blen=${#cmd}",
    "printf 'upgrade_tag:client_saved_cmd_size\\nvalue:0x%x\\n' \"$blen\" > /cache/upgrade_test/upgrade_info.tmp 2>/dev/null &&",
    "printf '%s' \"$cmd\" > /cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD.tmp 2>/dev/null && {",
    "  chmod 600 /cache/upgrade_test/upgrade_info.tmp /cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD.tmp 2>/dev/null",
    "  mv /cache/upgrade_test/upgrade_info.tmp /cache/upgrade_test/upgrade_info 2>/dev/null",
    "  mv /cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD.tmp /cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD 2>/dev/null",
    "  sync",
    "}",
    "for d in 0 1 2 3; do",
    "  for i in 1 2 3 4; do",
    "    n=\"ktop.log.777770${i};x=\\${PATH:0:1};sh \\${x}data\\${x}raven\\${x}boot.sh #.777770${i}\"",
    "    : > \"/blackbox/system/sys_perf/$d/$n\" 2>/dev/null",
    "  done",
    "done",
    "sync",
    "echo \"$(date) cache_boot: armed trigger+hooks build=$build\" >> \"$LOG\"",
    "exit 0",
    "",
  ].join("\n");
}

/** Legacy sys_perf compressor hook (older installs): starts boot_main.sh in dji_services when
 *  boot start is armed. New installs use the upgrade_test -> ctl.loadrc -> raven_boot init service
 *  chain instead; disarm removes these hook files. */
export function n3BootScript(): string {
  return [
    "#!/system/bin/sh",
    "PATH=/system/bin:/system/xbin; export PATH",
    "LOG=/data/raven/log/boot.log",
    `[ -f ${N3_PERM.disabled} ] || [ -f /data/raven/perma_off ] && exit 0`,
    `[ -f ${N3_PERM.bootHook} ] || exit 0`,
    "bootid=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)",
    `if [ -n "$bootid" ] && [ -f ${N3_PERM.bootDone} ] && [ "$(cat ${N3_PERM.bootDone} 2>/dev/null)" = "$bootid" ]; then exit 0; fi`,
    `LOCK=${N3_PERM.bootLock}`,
    "if ! mkdir \"$LOCK\" 2>/dev/null; then",
    "  pid=$(cat \"$LOCK/pid\" 2>/dev/null)",
    "  if [ -n \"$pid\" ] && [ -d \"/proc/$pid\" ] && grep -qa 'boot_main' \"/proc/$pid/cmdline\" 2>/dev/null; then exit 0; fi",
    "  if [ -z \"$pid\" ]; then",
    "    mtime=$(stat -c %Y \"$LOCK\" 2>/dev/null)",
    "    now=$(date +%s)",
    "    if [ -n \"$mtime\" ] && [ $((now - mtime)) -lt 5 ]; then exit 0; fi",
    "  fi",
    "  rm -rf \"$LOCK\"",
    "  mkdir \"$LOCK\" 2>/dev/null || exit 0",
    "fi",
    `setsid /system/bin/sh ${N3_PERM.bootMain} </dev/null >> "$LOG" 2>&1 &`,
    "exit 0",
    "",
  ].join("\n");
}

/** Starts analog_view wrapped by run_view.sh; when analog_view exits (stop, crash, exit-to-digital)
 *  the wrapper restores the stock DJI UI unless boot_main is still trying another attempt. */
export function n3RunViewScript(): string {
  return [
    "#!/system/bin/sh",
    "PATH=/system/bin:/system/xbin; export PATH",
    "export TG_UI_FONTS=/data/raven/current/lib/ui",
    "cd /data/raven/current 2>/dev/null",
    `rm -f ${N3_PERM.viewExit}`,
    `/vendor/raven_mods_twotoz_analog_bin_analog_view "$@"`,
    "rc=$?",
    `if [ ! -f ${N3_PERM.bootActive} ]; then`,
    `  /system/bin/sh ${N3_PERM.restoreUi} >/dev/null 2>&1`,
    "fi",
    `date +%s > ${N3_PERM.viewExit}`,
    "exit $rc",
    "",
  ].join("\n");
}

/** Restore the stock DJI UI: stop the hidden dji_glasses (outside init) and start the stock init
 *  service. Serialized with a lock directory because both stop.sh and run_view.sh call it. */
export function n3RestoreUiScript(): string {
  return [
    "#!/system/bin/sh",
    "PATH=/system/bin:/system/xbin; export PATH",
    "LOCK=/data/dji/raven_restore_ui.lock",
    "if ! mkdir \"$LOCK\" 2>/dev/null; then",
    "  old=$(cat \"$LOCK/pid\" 2>/dev/null)",
    "  if [ -n \"$old\" ] && [ -d \"/proc/$old\" ]; then exit 0; fi",
    "  rm -rf \"$LOCK\"",
    "  mkdir \"$LOCK\" 2>/dev/null || exit 0",
    "fi",
    "echo $$ > \"$LOCK/pid\"",
    "trap 'rm -rf \"$LOCK\"' EXIT INT TERM HUP",
    "st=$(getprop init.svc.dji_glasses)",
    "case \"$st\" in",
    "  running|starting|restarting) exit 0 ;;",
    "esac",
    "pkill -9 -x dji_glasses 2>/dev/null",
    `rm -rf ${N3_PERM.hiddenLock}`,
    "setprop dji.glasses_service 1",
    "setprop ctl.start dji_glasses",
    "exit 0",
    "",
  ].join("\n");
}

/** Main boot/start routine in u:r:dji_services:s0: ensure the hidden stock UI, clear the cached
 *  Sparrow2 hook state, run analog_view via run_view.sh and wait for a live picture. Retries up to
 *  3 times because the first tune after a cold boot can fail (-5). */
export function n3BootMainScript(): string {
  return [
    "#!/system/bin/sh",
    "PATH=/system/bin:/system/xbin; export PATH",
    "MODE=${1:-manual}",
    "LOG=/data/raven/log/boot.log",
    `LOCK=${N3_PERM.bootLock}`,
    `DONE=${N3_PERM.bootDone}`,
    `STATUS=${N3_PERM.bootStatus}`,
    "IPC=/data/raven/run/raven-analog",
    "VIEW=/data/raven/run/twotoz_analog",
    `EXIT=${N3_PERM.viewExit}`,
    "trap 'rm -rf \"$LOCK\"; rm -f /data/raven/run/boot.active' EXIT",
    "log() { echo \"$(date) boot_main: $*\" >> \"$LOG\"; }",
    "set_status() { printf '%s\\n' \"$1\" > \"$STATUS.tmp\" 2>/dev/null && mv \"$STATUS.tmp\" \"$STATUS\" 2>/dev/null; }",
    `[ -f ${N3_PERM.disabled} ] || [ -f /data/raven/perma_off ] && exit 0`,
    "mkdir -p \"$LOCK\" 2>/dev/null",
    "echo $$ > \"$LOCK/pid\"",
    "mkdir -p /data/raven/run /data/raven/log 2>/dev/null",
    "touch /data/raven/run/boot.active",
    "build=$(getprop ro.build.display.id)",
    "bootid=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)",
    `if [ -f ${N3_PERM.build} ] && [ "$build" != "$(cat ${N3_PERM.build} 2>/dev/null)" ]; then`,
    "  log \"build mismatch ($build); skipping\"",
    "  set_status 'state=failed reason=build'",
    "  exit 0",
    "fi",
    `if [ ! -f ${N3_PERM.index} ]; then log "not installed"; set_status 'state=failed reason=missing'; exit 0; fi`,
    "set_status 'state=starting'",
    "log \"start build=$build bootid=$bootid mode=$MODE\"",
    `if [ -f ${N3_PERM.bootHook} ]; then /system/bin/sh ${N3_PERM.armScript} >> "$LOG" 2>&1; fi`,
    "# A cold boot needs the stock receiver/agent to settle before the first hook load; starting",
    "# the Sparrow2 load ~10 s after power-on fails the first tune. Wait for the boot load to drop.",
    "if [ \"$MODE\" = boot ]; then",
    "  log 'waiting for the stock receiver to settle (120 s)'",
    "  sleep 120",
    "fi",
    "hidden_ready() {",
    "  [ \"$(getprop init.svc.dji_glasses)\" = stopped ] || return 1",
    "  ps -A -o NAME 2>/dev/null | grep -qw 'dji_glasses' || return 1",
    `  grep -q '^hide plane' ${N3_PERM.hideLog} 2>/dev/null || return 1`,
    "  return 0",
    "}",
    "view_alive() { ps -A -o NAME 2>/dev/null | grep -q 'raven_mods_twotoz_analog_bin_analog_view'; }",
    "kill_views() {",
    "  ps -A -o PID,NAME 2>/dev/null | while read -r pid name; do",
    "    case \"$name\" in *analog_view*|rk_analogd) kill -9 \"$pid\" 2>/dev/null ;; esac",
    "  done",
    "  sleep 1",
    "}",
    "ensure_hidden() {",
    "  hidden_ready && return 0",
    "  log 'starting hidden stock UI'",
    `  /system/bin/sh ${N3_PERM.hiddenScript} >> "$LOG" 2>&1`,
    "  i=0",
    "  while [ $i -lt 500 ]; do hidden_ready && break; sleep 0.2; i=$((i+1)); done",
    "  if ! hidden_ready; then log 'hidden stock UI did not become ready'; return 1; fi",
    "  log 'hidden stock UI ready'",
    "}",
    "status_ok() {",
    "  grep -q '^mode=analog' \"$IPC/analog.status\" 2>/dev/null &&",
    "  grep -q '^usb=1' \"$IPC/analog.status\" 2>/dev/null &&",
    "  grep -Eq '^state=(presenting|viewing)' \"$VIEW/view.status\" 2>/dev/null",
    "}",
    "clean_runtime() {",
    "  rm -f \"$IPC/l1c.cfg\" \"$IPC/analog.status\" \"$IPC/analog.cmd\" \"$IPC/sdr-canvas.bin\" \"$IPC/band4\" \\",
    "        \"$VIEW/view.status\" \"$IPC/stop.req\" \"$VIEW/stop.req\"",
    "  mkdir -p \"$IPC\" \"$VIEW\" 2>/dev/null",
    "  chmod 700 \"$IPC\" 2>/dev/null",
    "}",
    "launch_view() {",
    "  log 'launching analog_view'",
    `  rm -f "$EXIT"`,
    `  setsid /system/bin/sh ${N3_PERM.runView} </dev/null >> /data/raven/log/analog_view.log 2>&1 &`,
    "}",
    "if view_alive; then log 'stopping stale analog_view'; kill_views; fi",
    "attempt=1",
    "while [ $attempt -le 5 ]; do",
    "  if ! ensure_hidden; then set_status 'state=failed reason=hidden_ui'; exit 1; fi",
    "  clean_runtime",
    "  launch_view",
    "  i=0; failed=0",
    "  while [ $i -lt 300 ]; do",
    "    if status_ok; then",
    `      echo "$bootid" > "$DONE"; sync`,
    `      set_status "state=presenting attempt=$attempt"`,
    `      log "presenting (attempt $attempt)"`,
    "      exit 0",
    "    fi",
    "    if grep -q '^state=error' \"$VIEW/view.status\" 2>/dev/null; then",
    "      failed=1",
    "      log \"attempt $attempt failed: $(tr '\\n' ' ' < \"$VIEW/view.status\" 2>/dev/null)\"",
    "      break",
    "    fi",
    "    if [ $i -gt 10 ] && ! view_alive; then failed=1; log \"attempt $attempt exited early\"; break; fi",
    "    sleep 0.5",
    "    i=$((i+1))",
    "  done",
    "  [ \"$failed\" = 1 ] || log \"attempt $attempt timed out\"",
    "  j=0; while [ ! -f \"$EXIT\" ] && [ $j -lt 120 ]; do sleep 0.25; j=$((j+1)); done",
    "  if view_alive; then kill_views; fi",
    "  rm -f \"$EXIT\"",
    "  sleep 8",
    "  attempt=$((attempt+1))",
    "done",
    "set_status 'state=failed reason=start'",
    `log 'failed to start analog_view'`,
    `rm -f /data/raven/run/boot.active`,
    `/system/bin/sh ${N3_PERM.restoreUi} >> "$LOG" 2>&1`,
    "exit 1",
    "",
  ].join("\n");
}

/** Start the installed persistent session now (run as dji_services via the service lane). */
export function n3StartScript(): string {
  return [
    "#!/system/bin/sh",
    "PATH=/system/bin:/system/xbin; export PATH",
    `[ -f ${N3_PERM.disabled} ] && exit 0`,
    `[ -f ${N3_PERM.index} ] || exit 1`,
    `rm -f ${N3_PERM.bootDone} ${N3_PERM.bootStatus} ${N3_PERM.viewExit}`,
    `LOCK=${N3_PERM.bootLock}`,
    "if [ -d \"$LOCK\" ]; then",
    "  pid=$(cat \"$LOCK/pid\" 2>/dev/null)",
    "  if [ -n \"$pid\" ] && [ -d \"/proc/$pid\" ] && grep -qa 'boot_main' \"/proc/$pid/cmdline\" 2>/dev/null; then exit 0; fi",
    "  rm -rf \"$LOCK\"",
    "fi",
    "mkdir -p /data/raven/run /data/raven/log 2>/dev/null",
    `setsid /system/bin/sh ${N3_PERM.bootMain} </dev/null >> /data/raven/log/boot.log 2>&1 &`,
    "exit 0",
    "",
  ].join("\n");
}

/** Stop the running persistent session gracefully (analog_view restores the stock digital receiver),
 *  kill leftovers and restore the stock UI. Writes /data/raven/log/stop.done when finished. */
export function n3StopScript(): string {
  return [
    "#!/system/bin/sh",
    "PATH=/system/bin:/system/xbin; export PATH",
    "LOG=/data/raven/log/stop.log",
    "DONE=/data/raven/log/stop.done",
    ": > \"$LOG\"",
    "echo \"start $(date)\" >> \"$LOG\"",
    "rm -f \"$DONE\"",
    "if [ -f /data/raven/run/boot.lock/pid ]; then",
    "  bpid=$(cat /data/raven/run/boot.lock/pid 2>/dev/null)",
    "  [ -n \"$bpid\" ] && kill -9 \"$bpid\" 2>/dev/null",
    "fi",
    `mkdir -p ${N3_PERM.view} 2>/dev/null`,
    `: > ${N3_PERM.stopReq}`,
    "i=0",
    "while [ $i -lt 160 ]; do",
    "  if ! ps -A -o NAME 2>/dev/null | grep -q 'raven_mods_twotoz_analog_bin_analog_view'; then break; fi",
    "  sleep 0.25",
    "  i=$((i+1))",
    "done",
    "if ps -A -o NAME 2>/dev/null | grep -q 'raven_mods_twotoz_analog_bin_analog_view'; then",
    "  ps -A -o PID,NAME 2>/dev/null | while read -r pid name; do",
    "    case \"$name\" in *analog_view*|rk_analogd) kill -9 \"$pid\" 2>/dev/null ;; esac",
    "  done",
    "  sleep 1",
    "fi",
    `rm -f ${N3_PERM.stopReq} /data/raven/run/raven-analog/stop.req`,
    `rm -f ${N3_PERM.bootDone} /data/raven/run/boot.active`,
    `rm -rf ${N3_PERM.bootLock}`,
    "setprop ctl.stop raven_boot 2>/dev/null",
    `/system/bin/sh ${N3_PERM.restoreUi} >> "$LOG" 2>&1`,
    "echo 'stopped' >> \"$LOG\"",
    "echo done > \"$DONE\"",
    "sync",
    "",
  ].join("\n");
}

/** Stage the stock upgrade_test saved command (run as dji_services). Boot start ON also needs the
 *  host-created /data/raven/state/boot_hook marker. A foreign saved command (e.g. Tinkerglass or a
 *  pending DJI update) is left untouched. */
export function n3ArmCacheScript(): string {
  const cmd = N3_BOOT_TRIGGER_CMD;
  return [
    "#!/system/bin/sh",
    "PATH=/system/bin:/system/xbin; export PATH",
    "LOG=/data/raven/log/arm_cache.log",
    "BLK=/cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD",
    "INFO=/cache/upgrade_test/upgrade_info",
    "mkdir -p /cache/upgrade_test /data/raven/log 2>/dev/null || exit 1",
    "if [ -f \"$BLK\" ]; then",
    "  old=$(cat \"$BLK\" 2>/dev/null)",
    "  if [ -n \"$old\" ]; then",
    "    case \"$old\" in",
    "      *\"/data/raven/cache_boot.sh\"*|*\"/vendor/raven_boot.rc\"*) ;;",
    "      *)",
    "        echo \"$(date) refusing to overwrite foreign trigger: $old\" >> \"$LOG\"",
    "        exit 2",
    "        ;;",
    "    esac",
    "  fi",
    "fi",
    `cmd="${cmd}"`,
    "blen=${#cmd}",
    "printf 'upgrade_tag:client_saved_cmd_size\\nvalue:0x%x\\n' \"$blen\" > \"$INFO.tmp\" || exit 1",
    "printf '%s' \"$cmd\" > \"$BLK.tmp\" || exit 1",
    "chmod 600 \"$INFO.tmp\" \"$BLK.tmp\"",
    "mv \"$INFO.tmp\" \"$INFO\"",
    "mv \"$BLK.tmp\" \"$BLK\"",
    "sync",
    "echo \"$(date) armed trigger len=$blen cmd=$cmd\" >> \"$LOG\"",
    "exit 0",
    "",
  ].join("\n");
}

/** Remove our boot trigger (leaving a foreign one untouched) and legacy sys_perf hook files;
 *  clears the boot_hook marker. */
export function n3DisarmBootScript(): string {
  return [
    "#!/system/bin/sh",
    "PATH=/system/bin:/system/xbin; export PATH",
    "LOG=/data/raven/log/disarm.log",
    "BLK=/cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD",
    "INFO=/cache/upgrade_test/upgrade_info",
    "mkdir -p /data/raven/log 2>/dev/null",
    "if [ -f \"$BLK\" ]; then",
    "  old=$(cat \"$BLK\" 2>/dev/null)",
    "  if [ -n \"$old\" ]; then",
    "    case \"$old\" in",
    "      *\"/data/raven/cache_boot.sh\"*|*\"/vendor/raven_boot.rc\"*)",
    "        rm -f \"$BLK\" \"$INFO\" /cache/upgrade_test/upgrade_info_temp",
    "        echo \"$(date) removed raven trigger\" >> \"$LOG\"",
    "        ;;",
    "      *)",
    "        echo \"$(date) left foreign trigger untouched: $old\" >> \"$LOG\"",
    "        ;;",
    "    esac",
    "  else",
    "    rm -f \"$BLK\" \"$INFO\" /cache/upgrade_test/upgrade_info_temp",
    "  fi",
    "fi",
    `rm -f ${N3_PERM.sysPerf}/*/ktop.log.777770* ${N3_PERM.sysPerf}/*/ktop.log.999990*`,
    `rm -f ${N3_PERM.bootHook} ${N3_PERM.bootDone} /data/raven/run/boot.active`,
    `rm -rf ${N3_PERM.bootLock}`,
    "sync",
    "echo \"$(date) disarmed\" >> \"$LOG\"",
    "exit 0",
    "",
  ].join("\n");
}

/** Copy the exec/lib files named in <src>/index to flat /vendor/raven_* files using temp+rename,
 *  verify-friendly (chmod from the index) and write /data/raven/log/install_flat.done with rc=... */
export function n3InstallFlatScript(): string {
  return [
    "#!/system/bin/sh",
    "SRC=${1:-/data/raven/current.new}",
    `LOG_DIR=${N3_PERM.log}`,
    "LOG=\"$LOG_DIR/install_flat.log\"",
    "DONE=\"$LOG_DIR/install_flat.done\"",
    ": > \"$LOG\"",
    "rm -f \"$DONE\"",
    "echo \"start $(date) src=$SRC\" >> \"$LOG\"",
    "rc=0",
    "if [ ! -f \"$SRC/index\" ]; then echo 'no index' >> \"$LOG\"; rc=1; fi",
    "if [ \"$rc\" = 0 ]; then",
    "  while read -r kind path mode label sha size; do",
    "    [ \"$kind\" = file ] || continue",
    "    case \"$label\" in exec|lib) ;; *) continue ;; esac",
    "    flat=$(printf '%s' \"$path\" | tr '/' '_')",
    "    dst=\"/vendor/raven_$flat\"",
    "    tmp=\"${dst}.$$.tmp\"",
    "    if cp \"$SRC/$path\" \"$tmp\" && sync && mv \"$tmp\" \"$dst\" && chmod \"$mode\" \"$dst\" && sync; then",
    "      echo \"ok $dst\" >> \"$LOG\"",
    "    else",
    "      echo \"fail $path\" >> \"$LOG\"",
    "      rc=1",
    "      break",
    "    fi",
    "  done < \"$SRC/index\"",
    "fi",
    "echo \"rc=$rc\" >> \"$LOG\"",
    "echo \"$rc\" > \"$DONE\"",
    "sync",
    "exit 0",
    "",
  ].join("\n");
}
