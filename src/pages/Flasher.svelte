<script lang="ts">
  import { compareVersions } from "../lib/version.ts";
  import { fetchBuilds, loadBuild, type Build, type Bundle } from "../lib/builds.ts";
  import { makeGoggles, type GogState, type Step } from "../lib/goggles.ts";
  import { ENABLE_N3, models, compatible } from "../lib/models.ts";
  import N3Feedback from "../components/N3Feedback.svelte";
  import { mockBuilds, mockLoad } from "../lib/mock.ts";
  import GoggleStatus, { type Status } from "../components/GoggleStatus.svelte";
  import { selinuxDetails, selinuxSummary } from "../lib/selinux.ts";

  const q = new URLSearchParams(location.search);
  const mock = q.has("mock");
  // ?mock=installed / ?mock=tinkerglass: pretend goggles with RAVEN on them / with tinkerglass
  // ?mock=leftover: with the files an uninstalled tinkerglass left behind
  const mk = q.get("mock");
  const gog = makeGoggles(mock, mk === "installed" || mk === "tinkerglass" || mk === "leftover" || mk === "n3" ? mk : "clean");

  type Screen = "connect" | "pick" | "install" | "done";
  let screen = $state<Screen>("connect");
  let busy = $state("");
  let error = $state("");
  let st = $state<GogState | null>(null);
  let builds = $state<Build[]>([]);
  let showTest = $state(false);
  let selId = $state<string | null>(null);
  let bootStart = $state(true);
  let trace = $state<string[]>([]);

  // the running (or last) install
  type Phase = "download" | "upload" | "start" | "finish";
  let run = $state<{ build: Build | null; target: "ram" | "vendor"; remove: boolean; phase: Phase; pct: number;
    log: string[]; drawing?: boolean; ok?: boolean; rolledBack?: boolean; error?: string } | null>(null);
  let bundles = new Map<string, Bundle>();

  const usb = typeof navigator !== "undefined" && "usb" in navigator;
  // only builds with a standalone package (RAVEN with its own runtime) can be installed here
  const matching = $derived(builds.filter((b) => st && (ENABLE_N3 || (b.model ?? "G3") !== "N3") && compatible(st, b)));
  const visible = $derived(matching.filter((b) => showTest || b.channel !== "test"));
  // G3 (and N3 when ENABLE_N3 is true) on tested firmware install; anything else is read-only
  const detectionOnly = $derived(st && ((st.model !== "G3" && (!ENABLE_N3 || st.model !== "N3")) || !st.firmwareOk));
  const sel = $derived(visible.find((b) => b.id === selId) ?? null);
  const blocked = $derived(!st ? "not connected"
    : st.mode.route === "blocked" ? st.mode.reason
    : detectionOnly ? "No installation available for this device."
    : !st.ready ? (st.readyReason ?? selinuxSummary(st.selinux))
    : "");

  function isOn(b: Build) { return !!st?.raven && st.raven === b.mod_version; }
  function primaryLabel(b: Build | null): string {
    if (!b) return "Install";
    if (!st?.raven || st.ram) return `Install ${b.title}`;
    const c = compareVersions(b.mod_version, st.raven);
    return c > 0 ? `Update to ${b.title}` : c < 0 ? `Go back to ${b.title}` : "Reinstall";
  }
  function fmtDate(iso: string) {
    const h = (Date.now() - Date.parse(iso)) / 36e5;
    return h < 1 ? "just now" : h < 24 ? `${Math.round(h)} h ago` : new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  }
  function ensureSelection() {
    // The API orders each channel newest first. Never install a hidden test build.
    if (!sel) selId = (visible.find((b) => b.channel === "stable") ?? visible[0])?.id ?? null;
  }

  async function guard(label: string, f: () => Promise<void>) {
    busy = label; error = "";
    try { await f(); } catch (e) { error = e instanceof Error ? e.message : String(e); }
    finally { busy = ""; }
  }

  async function refresh(pending?: Promise<Build[]>) {
    confirmClean = false;
    st = await gog.state();
    builds = st.mode.route === "blocked" ? [] : mock ? mockBuilds : await (pending ?? fetchBuilds());
    ensureSelection();
  }

  // what turning ADB on is doing; kept after an error, to show where it stopped
  const note = (s: string) => { busy = s; trace = [...trace.slice(-200), s]; };
  const back = () => { st = null; error = ""; trace = []; screen = "connect"; };
  // One button: pick the goggles, auto-detect the model (G3 or N3), turn ADB on when it is off,
  // then read the state. A G3 on the tested firmware lands on the build picker; an N3, an unknown
  // model or untested firmware lands on the detection-only card. No model is chosen by hand.
  const connect = () => guard("Connecting…", async () => {
    trace = [];
    // Only public metadata. Never fetch a package until the user picks an action.
    const pending = mock ? undefined : fetchBuilds();
    // Connection may fail, take longer than the fetch, or lead to a blocked device.
    pending?.catch(() => {});
    await gog.connect(note, ENABLE_N3 ? "auto" : "G3");
    await refresh(pending);
    screen = "pick";
  });

  async function start(target: "ram" | "vendor") {
    const b = sel;
    if (!b || !st || !compatible(st, b)) return;
    // the checker decides; a blocked one installs nothing (buttons are off then too)
    if (st.mode.route === "blocked") { error = `${st.mode.reason} Nothing was installed.`; return; }
    run = { build: b, target, remove: false, phase: "download", pct: 0, log: [] };
    screen = "install";
    const log = (s: string) => {
      const ts = new Date().toISOString().slice(11, 23);
      run!.log = [...run!.log.slice(-200), `[${ts}] ${s}`];
    };
    log(`starting ${target} for ${b.id} (${b.channel}, ${b.model ?? "G3"})`);
    try {
      let bundle = bundles.get(b.id);
      if (!bundle) {
        log(`downloading ${b.id}…`);
        bundle = await (mock ? mockLoad : loadBuild)(b, (d, t) => (run!.pct = t ? d / t : 0));
        bundles.set(b.id, bundle);
        log("sha256 ok");
      }
      run.phase = "upload"; run.pct = 0;
      const r = await gog.run(bundle, {
        target, bootStart: target === "vendor" && bootStart && st.bootStartPossible, log,
        step: (s: Step) => {
          if (s === "start" || s === "health") { run!.phase = "start"; run!.pct = 0; }
          else if (s === "finish") run!.phase = "finish";
          else if (s === "commit") run!.pct = 1;
        },
        uiDrawing: drawing => { run!.drawing = drawing; },
        progress: (d, t) => (run!.pct = t ? d / t : 0),
      });
      run.ok = r.ok; run.rolledBack = r.rolledBack; run.error = r.error;
      if (r.ok) log(`running ${r.dir}`);
      else log(r.rolledBack ? `health check failed: rolled back (${r.error ?? ""})` : `failed: ${r.error ?? ""}`);
    } catch (e) {
      run.ok = false; run.error = e instanceof Error ? e.message : String(e); log(`error: ${run.error}`);
    }
    try { st = await gog.state(); } catch { /* reconnecting */ }
    screen = "done";
  }

  async function remove(purge = false) {
    if (!st) return;
    run = { build: null, target: "vendor", remove: true, phase: "upload", pct: 0, log: [] };
    screen = "install";
    const log = (s: string) => {
      const ts = new Date().toISOString().slice(11, 23);
      run!.log = [...run!.log.slice(-200), `[${ts}] ${s}`];
    };
    log("starting RAVEN removal");
    try {
      await gog.uninstall(purge, log);
      run.ok = true;
    } catch (e) {
      run.ok = false; run.error = e instanceof Error ? e.message : String(e); log(`error: ${run.error}`);
    }
    try { st = await gog.state(); } catch { /* reconnecting */ }
    screen = "done";
  }

  // deleting takes a second click, and asks again after every new check
  let confirmClean = $state(false);
  const removeTinkerglass = () => guard("Removing tinkerglass files…", async () => {
    confirmClean = false;
    await gog.removeTinkerglass(); await refresh();
  });

  const toggleBoot = () => guard("Changing start at power-on…", async () => { await gog.setBootStart(!st?.bootStart); await refresh(); });

  const leaveRam = () => guard("Ending the RAM try…", async () => { await gog.leaveRam(); await refresh(); });
  const stopRaven = () => guard("Stopping RAVEN…", async () => { await gog.leaveRam(); await refresh(); });
  const diagnosticLog = () => [
    `Timestamp: ${new Date().toISOString()}`,
    ...(st ? [`Model: ${st.model}`, `Firmware: ${st.firmware}`, `Firmware supported: ${st.firmwareOk}`] : []),
    ...(run?.build ? [`Build: ${run.build.id} (${run.build.channel})`, `Target: ${run.target}`, `Phase: ${run.phase}`, `Outcome: ${run.ok === undefined ? "in-progress" : run.ok ? "ok" : run.rolledBack ? "rolled-back" : "failed"}`] : []),
    "Connection:", ...trace,
    ...(st?.selinux ? [selinuxDetails(st.selinux)] : []),
  ].join("\n");
  const copyDiagnostics = () => guard("Copying diagnostics…", async () => { await navigator.clipboard.writeText(diagnosticLog()); });
  const copyLog = () => guard("Copying log…", async () => {
    await navigator.clipboard.writeText([diagnosticLog(), ...(run?.log ?? [])].join("\n"));
  });

  const PHASES: { id: Phase; label: (t: "ram" | "vendor") => string }[] = [
    { id: "download", label: () => "Download and check build" },
    { id: "upload", label: () => "Upload to the goggles" },
    { id: "start", label: () => run?.drawing ? "RAVEN UI running · final health check" : "Start and health check" },
    { id: "finish", label: (t) => (t === "ram" ? "Running from RAM" : "Keep it, boot start") },
  ];
  const order: Phase[] = ["download", "upload", "start", "finish"];
  // The N3 start check cannot tell what the wearer sees. Keep the build's model
  // available for the result even if the goggles disconnect during the refresh.
  const n3TrialStarted = $derived(!!run?.ok && !run.remove && run.target === "ram" && (run.build?.model === "N3" || st?.model === "N3"));
  // what the goggles' screen on the right shows
  const status = $derived.by((): Status => {
    if (busy) return { kind: "busy", title: busy };
    if (screen === "install" && run) {
      const k = Math.max(0, order.indexOf(run.phase));
      return {
        kind: "work",
        title: run.remove ? "Removing RAVEN" : `${run.target === "ram" ? "Trying" : "Installing"} ${run.build?.title ?? ""}`,
        phase: PHASES[k].label(run.target),
        pct: Math.min(1, (k + run.pct) / order.length),
      };
    }
    if (screen === "done" && run) {
      if (n3TrialStarted) return { kind: "trial", title: "N3 trial started", sub: "Picture unconfirmed" };
      return run.ok
        ? { kind: "ok", title: run.remove ? "RAVEN removed" : "Installation complete", sub: run.remove ? "Restart the goggles once to return to stock."
          : (st?.model ?? run.build?.model) === "N3" && run.target !== "ram" ? "Installed; starts its own analog view" : "Confirm live picture: Select Aircraft → ANALOG" }
        : { kind: "fail", title: run.rolledBack ? "Rolled back" : "That did not work", sub: run.rolledBack ? "Your previous version is back." : "The log on the left says why." };
    }
    if (st && detectionOnly) {
      return { kind: "ready", detectionOnly: true, rows: [
        ["Model", st.model], ["Firmware", st.firmware], ["Mode", "Detection only"],
      ] };
    }
    if (st) {
      return { kind: "ready", rows: [
        ["Firmware", st.firmware],
        ["Other mods", st.other ?? "none"],
        ["RAVEN", st.raven ? `${st.raven}${st.ram ? " · RAM try" : ""}` : "not installed"],
      ] };
    }
    if (error) return { kind: "fail", title: "Not connected", sub: "Check the cable and that the goggles are on." };
    return { kind: "plug" };
  });
  const stepNo = $derived(screen === "connect" ? 0 : screen === "pick" ? 1 : screen === "install" ? 2 : 3);
</script>

<div class="flasher">
  <div class="backdrop" aria-hidden="true"></div>
  <div class="bar">
  <div class="status">
    {#if mock}<span class="mock">Demo mode</span>{/if}
    {#if st}<span><i class="dot"></i>{st.model === "Unknown" ? "Unknown goggles" : st.model + " · " + models[st.model].stage} · {st.firmware}</span>{:else}<span><i class="dot off"></i>No goggles connected</span>{/if}
  </div>

  <nav class="steps">
    {#each detectionOnly ? ["Connect", "Compatibility"] : ["Connect", "Pick a build", "Install"] as label, i}
      <div class="step" class:on={i === stepNo} class:done={i < stepNo}><b>{i < stepNo ? "✓" : i + 1}</b>{label}</div>
    {/each}
  </nav>
  </div>

  <div class="layout">
  <div class="main">
    {#if screen === "connect"}
      <section class="hero enter">
        <div class="copy">
          <p class="kicker">RAVEN Flasher</p>
          <h1>Install RAVEN<br /><span>from your browser.</span></h1>
          <p class="lead">Connect over USB-C and power on your goggles. The flasher reads the model and firmware over ADB, and turns ADB on first when it is off.</p>
          {#if !usb && !mock}
            <div class="msg warn">This browser has no WebUSB. Open this page in Chrome or Edge on a computer.</div>
          {:else}
            <div class="connect-actions">
              <button class="btn red big" onclick={connect} disabled={!!busy}>{busy || "Connect goggles"}</button>
            </div>
            <p class="about">{ENABLE_N3
              ? `The flasher tells a Goggles 3 from a Goggles N3 by the goggles' own answers over USB, then does the rest on its own. With ADB off it turns on root ADB until the next restart; on N3 ${models.N3.firmware} that goes through a bug in the stock log export.`
              : `The flasher connects to your DJI Goggles 3 over USB and handles everything automatically. With ADB off it turns on root ADB until the next restart.`}</p>
            {#if trace.length}
              <div class="trace" aria-live="polite">{#each trace as line}<span>{line}</span>{/each}</div>
            {/if}
          {/if}
          <div class="check">
            <span>G3 Beta · {models.G3.firmware} · RAM trial or install</span>
            {#if ENABLE_N3}<span>N3 Early Alpha · {models.N3.firmware} only · install or RAM try (bring-up)</span>{/if}
          </div>
          <div class="msg support">Use stock firmware. Remove tinkerglass and other mods before installing RAVEN on G3.</div>
          {#if ENABLE_N3}<div class="msg n3"><p class="n3-head"><b>Goggles N3</b><span class="pill test">In development</span></p>The tooling is still under development. Don't flash N3 goggles unless you know exactly what you're doing and can recover them yourself.</div>{/if}
        </div>
      </section>

    {:else if screen === "pick" && st && detectionOnly && st.mode.route === "blocked"}
      <section class="col detection enter">
        {#if ENABLE_N3 && st.model === "N3"}<N3Feedback />{/if}
        <div class="card noloader">
          <h3>{st.model === "Unknown" ? "Model unconfirmed" : "Detection only"}</h3>
          <p>{st.mode.reason}</p>
          <button class="btn" onclick={back}>Back to connection</button>
        </div>
      </section>
    {:else if screen === "pick" && st}
      <section class="col enter">
        <div class="card dev">
          <div><small>Firmware</small><b>{st.firmware}</b></div>
          <div><small>Other mods</small><b>{st.other ?? "none"}</b></div>
          <div><small>RAVEN now</small><b>{st.raven ? `${st.raven}${st.ram ? " · RAM try" : st.bootStart ? " · at power-on" : ""}` : "—"}</b></div>
        </div>
        {#if st.mode.route === "blocked"}
          <div class="card noloader">
            <h3>Nothing can be installed right now</h3>
            <p>{st.mode.reason}</p>
            {#if st.mode.cleanup}
              {#if confirmClean}
                <p>This deletes the folder /vendor/tinkerglass for good. Your tinkerglass settings in /data/tinkerglass stay.</p>
                <button class="btn red" onclick={removeTinkerglass} disabled={!!busy}>{busy || "Yes, delete it"}</button>
                <button class="btn" onclick={() => (confirmClean = false)} disabled={!!busy}>Cancel</button>
              {:else}
                <button class="btn red" onclick={() => (confirmClean = true)} disabled={!!busy}>{busy || "Remove tinkerglass files"}</button>
              {/if}
            {/if}
            {#if !confirmClean}<button class="btn" onclick={() => guard("Checking…", refresh)} disabled={!!busy}>{busy || "Check again"}</button>{/if}
          </div>
        {:else}
          <div class="route alone">
            <b>{st.model === "N3"
              ? (st.raven ? (st.ram ? "RAVEN is running from RAM" : "RAVEN is installed") : "Install or try from RAM")
              : st.raven ? "RAVEN is on these goggles" : "Installs standalone"}</b>
            <span>{st.model === "N3"
              ? (st.raven && !st.ram
                ? "Install another build over it, or manage it below. The N3 runs its own analog view; there is no entry in DJI’s menu."
                : "A permanent N3 install stays after reboot and can start at power-on; a RAM try ends on reboot. RAVEN runs its own analog view; there is no entry in DJI’s menu.")
              : st.raven
              ? "Install another build over it, or manage it below. Only ANALOG is added to Select Aircraft."
              : "RAVEN brings its own small runtime: nothing else is needed. It adds one entry to the goggles: ANALOG in Select Aircraft."}</span>
          </div>
          {#if st.mode.note}<div class="msg">{st.mode.note}</div>{/if}
          {#if st.model === "N3"}<div class="msg warn">N3 Early Alpha supports firmware {models.N3.firmware} only. The first start loads the Sparrow2 hook and can take a few minutes; check the picture in the goggles.</div>{/if}
          <div class="msg warn">Don't upgrade or downgrade the DJI firmware while RAVEN is on the goggles. {st.model} support requires {st.model === "N3" ? models.N3.firmware : models.G3.firmware}. Remove RAVEN first if you must change firmware.</div>
          {#if blocked}<div class="msg warn">{blocked}</div>{/if}
        {/if}
        {#if st.selinux}
          <div class="card manage">
            <details open={!st.ready}>
              <summary>Connection and SELinux diagnostics</summary>
              <pre class="log">{diagnosticLog()}</pre>
            </details>
            <button class="row" onclick={copyDiagnostics} disabled={!!busy}>Copy diagnostics<span class="chev">›</span></button>
            {#if !st.ready}
              <button class="row" onclick={() => guard("Checking…", refresh)} disabled={!!busy}>Check again<span class="chev">›</span></button>
            {/if}
          </div>
        {/if}
        {#if st.ram}
          <div class="msg">A RAM try is running. A reboot ends it, or <button class="link inline" onclick={leaveRam} disabled={!!busy}>end it now</button>.</div>
        {/if}
        {#if st.mode.route !== "blocked"}
        <div class="card picker">
          {#if sel}
            <div class="chosen" aria-hidden="true">
              <strong>{sel.title}</strong>
              <span class="pill {sel.channel}">{sel.channel}</span>
              {#if isOn(sel)}<span class="pill inst">{st.ram ? "in RAM" : "installed"}</span>{/if}
              <span class="date">{fmtDate(sel.date)}</span>
              {#if visible.length > 1}
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="m5 8 5 5 5-5" />
                </svg>
              {/if}
            </div>
            <select aria-label="RAVEN build" bind:value={selId} disabled={!!busy || visible.length === 1}>
              {#each visible as b (b.id)}
                <option value={b.id}>{b.title} · {b.channel} · {fmtDate(b.date)}{isOn(b) ? (st.ram ? " · in RAM" : " · installed") : ""}</option>
              {/each}
            </select>
          {:else}
            <div class="row empty">{matching.length ? "Only test builds are available." : "No compatible builds for this model and firmware."}</div>
          {/if}
        </div>
        {#if sel}<p class="notes">{#each sel.notes.split("\n") as n}<span>{n}</span>{/each}</p>{/if}
        <div class="btns">
          <button class="btn" onclick={() => start("ram")} disabled={!sel || !!blocked || !!busy}>Try in RAM<small>gone after a reboot</small></button>
          <button class="btn red" onclick={() => start("vendor")} disabled={!sel || !!blocked || !!busy}>{primaryLabel(sel)}<small>stays after a reboot</small></button>
        </div>
        <div class="opts">
          {#if st.bootStartPossible}<label><input type="checkbox" bind:checked={bootStart} /> Start RAVEN at every boot</label>{/if}
          <label><input type="checkbox" checked={showTest} onchange={(e) => {
            showTest = e.currentTarget.checked;
            ensureSelection();
          }} /> Show test builds</label>
        </div>
        {/if}
        {#if st.raven && st.mode.route !== "blocked"}
          <div class="card manage">
            <h2>On the goggles</h2>
            {#if !st.ram}<button class="row sw-row" role="switch" aria-checked={!!st.bootStart} onclick={toggleBoot} disabled={!!busy || !st.bootStartPossible}>
              <span class="sw-text">Start at power-on<small>{st.model === "N3" ? "starts the analog view automatically after boot" : "hold BACK at power-on to skip once"}</small></span>
              <span class="sw" class:on={st.bootStart} aria-hidden="true"><i></i></span>
            </button>{/if}
            {#if st.model === "N3" && !st.ram && st.running}
              <button class="row" onclick={stopRaven} disabled={!!busy}>Stop RAVEN now<span class="m">back to stock digital; start it again from here</span><span class="chev">›</span></button>
            {/if}
            <button class="row" onclick={() => remove(false)} disabled={!!busy}>Remove RAVEN<span class="m">back to stock (restart the goggles afterwards); your channels are kept</span><span class="chev">›</span></button>
          </div>
        {/if}
      </section>

    {:else if (screen === "install" || screen === "done") && run}
      <section class="col enter">
        {#if screen === "done"}
          <div class="result" class:bad={!run.ok}>
            {#if n3TrialStarted}
              <h1>N3 trial started</h1>
              <p><strong>Picture unconfirmed.</strong> Check for live camera video in the goggles. If you see only the background, choose “Copy the log” below and report what you saw.</p>
            {:else}
              <h1>{run.ok ? (run.remove ? "RAVEN removed" : run.target === "ram" ? `${run.build?.title} runs from RAM` : `${run.build?.title} is installed`)
                : run.rolledBack ? "Health check failed: your previous version is back" : "That did not work"}</h1>
              <p>{run.ok ? (run.remove ? "The stock UI is running. Restart the goggles once (off and on) to finish: that also returns the radio fully to stock." : run.target === "ram" ? "Try it now: Select Aircraft → ANALOG and confirm the live picture in the goggles. A reboot brings back what you had."
                : (st?.model ?? run.build?.model) === "N3"
                  ? `${st?.bootStart ? "Starts at every boot. " : ""}The N3 runs its own analog view; confirm the live picture in the goggles. There is no entry in DJI’s menu. Don't upgrade or downgrade the DJI firmware from now on: N3 support requires ${models.N3.firmware}.`
                  : `${st?.bootStart ? "Starts at every boot. " : ""}Confirm the live picture in the goggles: Select Aircraft → ANALOG. Don't upgrade or downgrade the DJI firmware from now on: G3 support requires ${models.G3.firmware}.`)
                : run.error ?? ""}</p>
            {/if}
          </div>
        {/if}
        <div class="card">
          <h2>{run.remove ? "Removing RAVEN" : `${run.target === "ram" ? "Trying" : "Installing"} ${run.build?.title ?? ""}`}{screen === "install" ? " — keep the goggles plugged in" : ""}</h2>
          {#each run.remove ? [] : PHASES as p}
            {@const i = order.indexOf(p.id)}
            {@const cur = order.indexOf(run.phase)}
            {@const failed = i === cur && screen === "done" && !run.ok}
            <div class="st" class:failed class:ok={i < cur || (screen === "done" && run.ok)} class:run={i === cur && screen === "install"} class:wait={i > cur}>
              <span class="i">{failed ? "×" : i < cur || (screen === "done" && run.ok) ? "✓" : i === cur && screen === "install" ? "●" : "○"}</span>{p.label(run.target)}
              {#if i === cur && screen === "install" && run.pct > 0 && run.pct < 1}<span class="m">{Math.round(run.pct * 100)} %</span>{/if}
            </div>
          {/each}
          <pre class="log">{run.log.slice(-6).join("\n")}</pre>
        </div>
        {#if screen === "done"}
          <div class="card manage">
            <h2>Next</h2>
            <button class="row" onclick={() => { screen = "pick"; }}>Back to builds<span class="chev">›</span></button>
            {#if st?.ram}<button class="row" onclick={leaveRam} disabled={!!busy}>End the RAM try now<span class="m">as a reboot would</span><span class="chev">›</span></button>{/if}
            {#if st?.model === "N3" && st.running && !st.ram}<button class="row" onclick={stopRaven} disabled={!!busy}>Stop RAVEN now<span class="m">back to stock digital</span><span class="chev">›</span></button>{/if}
            {#if st?.raven}<button class="row" onclick={() => remove(false)} disabled={!!busy}>Remove RAVEN<span class="m">back to stock; your channels are kept</span><span class="chev">›</span></button>{/if}
            <button class="row" onclick={copyLog}>Copy the log<span class="chev">›</span></button>
          </div>
        {/if}
      </section>
    {/if}
    {#if error}<div class="msg err col">{error}
      {#if error.includes("Interface 4")}<span>Zadig: <a href="https://zadig.akeo.ie/" target="_blank" rel="noreferrer">zadig.akeo.ie</a> · <a href="/#faq" target="_blank">more in the FAQ</a></span>{/if}
    </div>{/if}
  </div>
  <aside class="side"><GoggleStatus {status} /></aside>
  </div>
</div>

<style>
  .connect-actions{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
  .about{color:var(--faint);font-size:13px;line-height:1.5;margin-top:18px;max-width:520px}
  .trace{display:flex;flex-direction:column;gap:2px;margin-top:12px;font:12.5px/1.5 ui-monospace,Consolas,monospace;color:var(--faint)}
  .flasher{position:relative;padding-bottom:64px;isolation:isolate}
  .backdrop{position:fixed;inset:0;z-index:-1;background:url(/feed.webp) center/cover;filter:blur(18px) brightness(.32) saturate(1.2);transform:scale(1.08)}
  .backdrop:after{content:"";position:absolute;inset:0;background:radial-gradient(800px 420px at 18% 20%,rgba(237,1,1,.16),transparent 70%),linear-gradient(180deg,rgba(7,9,12,.35),rgba(7,9,12,.85))}
  .bar{width:min(1120px,calc(100% - 32px));margin:22px auto 0;display:flex;align-items:center;gap:20px;padding:10px 12px 10px 22px;border-radius:18px;
    background:rgba(16,20,25,.6);border:1px solid var(--line);backdrop-filter:blur(14px)}
  .bar .steps{margin:0 0 0 auto;order:2}
  .status{display:flex;gap:16px;align-items:center;color:var(--muted);font-size:14px}
  .mock{background:rgba(255,176,32,.15);color:var(--warn);font-weight:700;font-size:12px;letter-spacing:.06em;text-transform:uppercase;padding:4px 10px;border-radius:99px}
  .dot{width:9px;height:9px;border-radius:50%;display:inline-block;background:var(--lock);margin-right:8px}
  .dot.off{background:var(--faint)}
  .noloader{padding:24px;border-color:rgba(255,176,32,.35)}
  .noloader h3{font-size:19px;color:var(--warn)}
  .noloader p{color:var(--muted);font-size:15px;line-height:1.55;margin:10px 0 18px}
  .noloader .btn{width:100%}
  .detection{display:grid;gap:16px}
  .route{display:flex;flex-direction:column;gap:4px;background:rgba(16,20,25,.78);backdrop-filter:blur(14px);border:1px solid var(--line);border-left:4px solid var(--lock);border-radius:12px;padding:14px 18px;margin-bottom:16px}
  .route.alone{border-left-color:var(--red)}
  .route b{font-size:16px}
  .route span{color:var(--muted);font-size:14px;line-height:1.5}
  .steps{display:flex;justify-content:center;margin:30px 0 26px;padding:6px 10px}
  .step{display:flex;align-items:center;gap:10px;color:var(--faint);font-size:15px;font-weight:600}
  .step b{width:28px;height:28px;border-radius:50%;border:2px solid var(--faint);display:grid;place-items:center;font-size:13px}
  .step.on{color:#fff}.step.on b{border-color:var(--red);background:var(--red);box-shadow:0 0 0 5px rgba(237,1,1,.18)}
  .step b{transition:background .3s,border-color .3s,box-shadow .3s}
  .step.done{color:var(--muted)}.step.done b{border-color:var(--lock);color:var(--lock)}
  .step+.step:before{content:"";width:56px;height:2px;background:var(--line);margin:0 16px}
  .step.on:before,.step.done:before{background:linear-gradient(90deg,var(--lock),var(--red))}
  .col{width:100%;margin:0}
  .card{background:rgba(16,20,25,.78);backdrop-filter:blur(14px);border:1px solid var(--line);border-radius:16px;overflow:hidden;margin-bottom:16px;box-shadow:0 24px 60px rgba(0,0,0,.35)}
  .enter{animation:enter .6s cubic-bezier(.2,.8,.2,1) both}
  @keyframes enter{from{opacity:0;transform:translateY(18px)}}
  .card h2{font-size:14px;font-weight:600;color:var(--muted);padding:18px 24px 10px;letter-spacing:.05em;text-transform:uppercase}
  .row{display:flex;align-items:center;width:100%;min-height:62px;padding:0 24px;position:relative;font-size:18px;text-align:left}
  .row+.row{border-top:1px solid var(--line)}
  .row:hover:not(:disabled){background:var(--sel)}
  .picker{position:relative}
  .picker:focus-within{outline:2px solid var(--red);outline-offset:3px}
  .chosen{display:flex;align-items:center;min-height:62px;padding:12px 18px;font-size:18px}
  .chosen strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-right:auto}
  .chosen .date{margin-left:16px;color:var(--muted);font-size:14px;white-space:nowrap}
  .chosen svg{flex:none;margin-left:12px}
  .picker select{position:absolute;inset:0;width:100%;height:100%;opacity:0;color-scheme:dark;font:inherit;cursor:pointer}
  .picker select:disabled{cursor:default}
  .picker:has(select:enabled:hover){background:var(--sel)}
  @media(max-width:540px){
    .chosen{padding:10px 12px;font-size:16px}
    .chosen .date{display:none}
    .chosen .pill{margin-left:6px;padding:4px 6px;font-size:10px}
  }
  .row .m{margin-left:auto;color:var(--muted);font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:55%}
  .row.empty{color:var(--faint)}
  .chev{color:var(--faint);margin-left:14px}
  .sw-text{display:flex;flex-direction:column;gap:2px}
  .sw-text small{color:var(--muted);font-size:13px;font-weight:400}
  .sw{margin-left:auto;flex:none;width:48px;height:28px;border-radius:14px;background:var(--line);position:relative;transition:background .2s}
  .sw i{position:absolute;top:3px;left:3px;width:22px;height:22px;border-radius:50%;background:#fff;transition:transform .2s}
  .sw.on{background:var(--red)}
  .sw.on i{transform:translateX(20px)}
  .sw-row{padding-top:10px;padding-bottom:10px}
  .manage .row .chev:first-child,.manage .row>.chev{margin-left:auto}
  .manage summary{padding:18px 24px;cursor:pointer;color:var(--muted)}
  .manage .row .m+.chev{margin-left:14px}
  .pill{font-size:11px;font-weight:700;letter-spacing:.07em;padding:4px 9px;border-radius:99px;margin-left:12px;text-transform:uppercase}
  .pill.stable{background:rgba(53,208,127,.14);color:var(--lock)}
  .pill.latest{background:rgba(255,255,255,.1);color:#fff}
  .pill.test{background:rgba(255,176,32,.15);color:var(--warn)}
  .pill.inst{background:rgba(237,1,1,.16);color:#ff5a5a}
  .dev{display:flex}
  .dev div{flex:1;padding:14px 20px}.dev div+div{border-left:1px solid var(--line)}
  .dev small{display:block;color:var(--faint);font-size:12px;text-transform:uppercase;letter-spacing:.08em;margin-bottom:6px}
  .dev b{font-size:16px}
  .notes{color:var(--muted);font-size:14px;line-height:1.6;margin:-4px 4px 0;display:flex;flex-wrap:wrap;gap:4px 18px}
  .notes span:before{content:"· ";color:var(--red)}
  .btns{display:flex;gap:14px;margin-top:20px}
  .btn{flex:1;min-height:58px;border-radius:12px;display:grid;place-items:center;font-weight:700;font-size:17px;border:1px solid var(--line);background:var(--cell);padding:8px}
  .btn:hover:not(:disabled){border-color:rgba(255,255,255,.25)}
  .btn{transition:transform .2s,filter .2s,border-color .2s}
  .btn:hover:not(:disabled){transform:translateY(-2px)}
  .btn.red{background:var(--red);border-color:var(--red);box-shadow:0 10px 30px rgba(237,1,1,.3)}
  .btn.red:hover:not(:disabled){filter:brightness(1.1)}
  .btn small{display:block;font-weight:500;font-size:12px;color:rgba(255,255,255,.7);margin-top:2px}
  .big{width:340px;max-width:100%;min-height:64px;margin-top:32px;font-size:19px;flex:none}
  .opts{display:flex;gap:26px;justify-content:center;margin-top:16px;color:var(--muted);font-size:14px}
  .opts input{accent-color:var(--red);margin-right:6px}
  .hint{color:var(--faint);font-size:13px;text-align:center;margin-top:12px;line-height:1.5}
  .layout{width:min(1180px,calc(100% - 32px));margin:40px auto 0;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:56px;align-items:start}
  .side{position:sticky;top:96px}
  .hero{padding-top:28px}
  .copy{display:flex;flex-direction:column;align-items:flex-start}
  .kicker{color:var(--red);font-weight:700;letter-spacing:.16em;text-transform:uppercase;font-size:13px}
  .hero h1{font-size:clamp(32px,4vw,52px);line-height:1.05;letter-spacing:-.025em;font-weight:800;margin-top:14px}
  .hero h1 span{color:#ff2a2a}
  .lead{color:#b8c0cc;font-size:18px;margin-top:18px;line-height:1.55}
  .link{color:var(--muted);font-size:14px;margin-top:18px;text-decoration:underline;text-underline-offset:3px}
  .link.inline{margin:0;font-size:inherit}
  .check{display:flex;flex-direction:column;gap:10px;margin-top:36px;color:var(--muted);font-size:15px}
  .check span:before{content:"✓";color:var(--lock);margin-right:8px;font-weight:700}
  .msg{border:1px solid var(--line);background:var(--card);border-radius:12px;padding:12px 16px;color:var(--muted);font-size:14px;margin-bottom:16px}
  .msg.warn{border-color:rgba(255,176,32,.4);color:var(--warn)}
  .msg.err{border-color:rgba(237,1,1,.5);color:#ff6b6b;margin-top:16px;white-space:pre-wrap}
  .hero .msg{margin-top:36px}
  .hero .msg.support{margin-top:20px}
  .hero .msg.n3{margin-top:0;border-color:rgba(255,176,32,.35);background:linear-gradient(90deg,rgba(255,176,32,.07),var(--card) 60%);line-height:1.5}
  .n3-head{display:flex;align-items:center;margin-bottom:4px}
  .n3-head b{color:#fff;font-size:15px}
  .st{display:flex;align-items:center;height:52px;padding:0 24px;font-size:16px}
  .st+.st{border-top:1px solid var(--line)}
  .st .i{width:26px;font-weight:700}
  .st.ok .i{color:var(--lock)}.st.failed .i,.st.run .i{color:var(--red)}.st.wait{color:var(--faint)}
  .st .m{margin-left:auto;color:var(--muted);font-size:14px}
  .noloader .btn+.btn{margin-top:10px}
  .log{font:12.5px/1.6 ui-monospace,Consolas,monospace;color:var(--faint);padding:14px 24px;border-top:1px solid var(--line);min-height:96px;white-space:pre-wrap;overflow-wrap:anywhere;margin:0}
  .result{text-align:center;margin:10px 0 28px}
  .result h1{font-size:28px}
  .result p{color:var(--muted);font-size:17px;margin-top:12px}
  .result.bad h1{color:#ff6b6b}
  @media (max-width:900px){
    .layout{grid-template-columns:minmax(0,1fr);gap:28px;margin-top:24px}
    .side{position:static;order:-1;width:100%;max-width:520px;justify-self:center}
    .hero{padding-top:0}
    .bar{flex-direction:column;gap:8px;padding:12px}
    .bar .steps{margin:0;order:0}
  }
  @media (prefers-reduced-motion:reduce){.enter{animation:none}}
  @media (max-width:720px){
    .steps{margin:20px 0 18px}
    .step{font-size:13px;gap:6px}
    .step+.step:before{width:18px;margin:0 8px}
    .dev{flex-direction:column}
    .dev div+div{border-left:0;border-top:1px solid var(--line)}
    .row{flex-wrap:wrap;padding:12px 18px;font-size:16px;gap:6px 0}
    .row .m{margin-left:0;max-width:100%;width:100%;font-size:13px}
    .btns{flex-direction:column}
    .opts{flex-direction:column;align-items:center;gap:10px}
    .lead{font-size:16px}
    .big{width:100%}
    .check{gap:8px;margin-top:28px}
    .result h1{font-size:22px}
    .manage .row .m{width:auto}
  }
</style>
