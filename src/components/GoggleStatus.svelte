<script lang="ts">
  // The goggles' screen next to the flasher, in the RAVEN UI style: what to do now, or what is happening.
  export type Status =
    | { kind: "plug" }
    | { kind: "busy"; title: string }
    | { kind: "ready"; rows: [string, string][]; detectionOnly?: boolean }
    | { kind: "work"; title: string; phase: string; pct: number }
    | { kind: "ok"; title: string; sub: string }
    | { kind: "fail"; title: string; sub: string };
  let { status }: { status: Status } = $props();
</script>

<div class="goggle">
  <div class="feed" class:dim={status.kind !== "ok"}></div>
  {#key status.kind}
    <div class="card">
      <div class="hd">
        <img src="/raven-logo-hero.png" alt="RAVEN" />
        <span class="pill {status.kind}">
          <i></i>{status.kind === "plug" ? "Waiting" : status.kind === "busy" ? "Working" : status.kind === "ready" ? "Connected"
            : status.kind === "work" ? "Flashing" : status.kind === "ok" ? "Done" : "Failed"}
        </span>
      </div>

      {#if status.kind === "plug"}
        <div class="cable-art" aria-hidden="true">
          <svg viewBox="0 0 220 60">
            <rect class="port" x="150" y="18" width="56" height="24" rx="12" />
            <rect class="port-in" x="158" y="25" width="40" height="10" rx="5" />
            <g class="cable">
              <path d="M0 30 H88" />
              <rect x="86" y="20" width="40" height="20" rx="6" />
              <rect x="126" y="25" width="26" height="10" rx="4" />
            </g>
          </svg>
        </div>
        <b class="t">Plug in your goggles</b>
        <span class="s">USB-C cable · power them on · then Connect</span>
      {:else if status.kind === "busy"}
        <div class="spin" aria-hidden="true"></div>
        <b class="t">{status.title}</b>
        <span class="s">Keep the goggles plugged in</span>
      {:else if status.kind === "ready"}
        <div class="rows">
          {#each status.rows as [k, v]}<div class="row"><span>{k}</span><b>{v}</b></div>{/each}
        </div>
        {#if !status.detectionOnly}<span class="s next">Pick a build <em>›</em></span>{/if}
      {:else if status.kind === "work"}
        <b class="t">{status.title}</b>
        <span class="s">{status.phase}</span>
        <div class="bar"><span style="width:{Math.round(status.pct * 100)}%"></span></div>
        <b class="pct">{Math.round(status.pct * 100)} %</b>
      {:else if status.kind === "ok"}
        <svg class="mark" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="24" /><path d="M15 27 l7 7 l15 -16" /></svg>
        <b class="t">{status.title}</b>
        <span class="s">{status.sub}</span>
      {:else}
        <svg class="mark bad" viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="24" /><path d="M18 18 l16 16 M34 18 l-16 16" /></svg>
        <b class="t">{status.title}</b>
        <span class="s">{status.sub}</span>
      {/if}
    </div>
  {/key}
  <div class="glare"></div>
</div>

<style>
  .goggle{position:relative;aspect-ratio:16/10;border-radius:22px;overflow:hidden;background:#000;display:grid;place-items:center;
    box-shadow:0 50px 100px rgba(0,0,0,.7),0 0 0 1px rgba(255,255,255,.18),0 0 0 9px #05070a,0 0 0 10px rgba(255,255,255,.1)}
  .feed{position:absolute;inset:0;background:url(/feed.webp) center/cover;transition:filter .8s}
  .feed.dim{filter:brightness(.45) saturate(.8) blur(2px)}
  .glare{position:absolute;inset:0;pointer-events:none;background:linear-gradient(115deg,rgba(255,255,255,.12),rgba(255,255,255,0) 38%)}

  .card{position:relative;width:min(78%,380px);display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;
    padding:18px 22px 22px;border-radius:14px;background:#101419;border:1px solid rgba(255,255,255,.08);box-shadow:0 20px 50px rgba(0,0,0,.5);
    animation:in .45s cubic-bezier(.2,.8,.2,1) both}
  @keyframes in{from{opacity:0;transform:translateY(10px) scale(.98)}}
  .hd{align-self:stretch;display:flex;align-items:center;justify-content:space-between;padding-bottom:12px;margin-bottom:10px;border-bottom:1px solid rgba(255,255,255,.08)}
  .hd img{height:20px}
  .pill{display:flex;align-items:center;gap:6px;font-size:10.5px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
  .pill i{width:7px;height:7px;border-radius:50%;background:var(--faint)}
  .pill.ready i,.pill.ok i{background:var(--lock)}
  .pill.work i,.pill.busy i{background:var(--red);animation:blink 1s ease-in-out infinite}
  .pill.fail i{background:var(--red)}
  .pill.plug i{background:var(--warn);animation:blink 1.6s ease-in-out infinite}
  @keyframes blink{50%{opacity:.25}}
  .t{font-size:19px;font-weight:800;letter-spacing:-.01em;margin-top:4px}
  .s{font-size:13px;color:var(--muted);line-height:1.45}

  .cable-art{width:100%;margin:6px 0 4px}
  .cable-art svg{width:100%;height:auto}
  .port{fill:#1b2027;stroke:rgba(255,255,255,.2)}
  .port-in{fill:#05070a}
  .cable path{fill:none;stroke:#9aa3ab;stroke-width:6;stroke-linecap:round}
  .cable rect{fill:#c9d0d8}
  .cable rect:last-child{fill:#e8ecf2}
  .cable{animation:plug 2.4s cubic-bezier(.6,0,.3,1) infinite}
  @keyframes plug{0%,15%{transform:translateX(-26px)}45%,80%{transform:translateX(30px)}100%{transform:translateX(-26px)}}

  .spin{width:40px;height:40px;border-radius:50%;border:4px solid rgba(255,255,255,.1);border-top-color:var(--red);animation:rot .8s linear infinite;margin:6px 0}
  @keyframes rot{to{transform:rotate(360deg)}}

  .rows{align-self:stretch;display:flex;flex-direction:column}
  .row{display:flex;justify-content:space-between;gap:12px;padding:8px 2px;font-size:14px}
  .row+.row{border-top:1px solid rgba(255,255,255,.06)}
  .row span{color:var(--muted)}
  .next{margin-top:10px;color:#fff;font-weight:700}
  .next em{font-style:normal;color:var(--red);display:inline-block;animation:nudge 1.2s ease-in-out infinite}
  @keyframes nudge{50%{transform:translateX(4px)}}

  .bar{align-self:stretch;height:6px;border-radius:3px;background:rgba(255,255,255,.08);overflow:hidden;margin-top:14px}
  .bar span{display:block;height:100%;border-radius:3px;background:linear-gradient(90deg,var(--red),#ff6b6b);transition:width .3s ease;
    background-size:200% 100%;animation:sheen 1.2s linear infinite}
  @keyframes sheen{from{background-position:100% 0}to{background-position:-100% 0}}
  .pct{font-size:28px;font-weight:800;margin-top:6px;font-variant-numeric:tabular-nums}

  .mark{width:56px;height:56px;margin:4px 0}
  .mark circle{fill:none;stroke:var(--lock);stroke-width:3;stroke-dasharray:151;stroke-dashoffset:151;animation:draw .6s ease forwards}
  .mark path{fill:none;stroke:var(--lock);stroke-width:4;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:40;stroke-dashoffset:40;animation:draw .4s ease .5s forwards}
  .mark.bad circle,.mark.bad path{stroke:var(--red)}
  @keyframes draw{to{stroke-dashoffset:0}}

  @media (prefers-reduced-motion:reduce){
    .card,.cable,.spin,.pill i,.next em,.bar span{animation:none}
    .mark circle,.mark path{animation:none;stroke-dashoffset:0}
  }
</style>
