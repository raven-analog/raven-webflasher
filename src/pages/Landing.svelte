<script lang="ts">
  import { go } from "../lib/route.svelte.ts";
  import { isMobile, hasWebUsb } from "../lib/env.ts";
  import { reveal, scrollProgress, tilt } from "../lib/motion.ts";
  import MenuDemo from "../components/MenuDemo.svelte";
  import Pipeline from "../components/Pipeline.svelte";
  import N3Feedback from "../components/N3Feedback.svelte";
  import { ENABLE_N3, models } from "../lib/models.ts";

  const steps = [
    { t: "Plug in", d: "Connect the goggles to a computer with a USB-C cable and power them on." },
    { t: "Pick a build", d: "Open the flasher in Chrome or Edge, connect, and choose a stable, latest or test build." },
    { t: "Try or install", d: "Try it in RAM, or install it so it starts at every boot. Update later with one click." },
  ];
  const faq = [
    {
      q: "Which goggles and firmware?",
      a: ENABLE_N3
        ? `G3 Beta supports stock firmware ${models.G3.firmware}. N3 Early Alpha is on ${models.N3.firmware} only. The flasher detects both models and can install on both; the N3 build is bring-up on the test channel and may not show a picture yet.`
        : `DJI Goggles 3 on stock firmware ${models.G3.firmware}. The flasher checks your model and firmware automatically over USB.`,
    },
    ...(ENABLE_N3 ? [{ q: "What about the Goggles N3?", a: "The N3 tooling is still under development and not ready for general use. Don't flash N3 goggles unless you know exactly what you're doing and can recover them yourself. If you're unsure, wait for a release that lists the N3 as supported." }] : []),
    { q: "Which setups are supported?", a: "For now only fully stock goggles. tinkerglass isn't supported yet: adding RAVEN to tinkerglass is coming later. Until then, remove tinkerglass before you install RAVEN. Other mods, mod loaders or modified firmware are not supported: the flasher looks for them and installs nothing next to them." },
    { q: "How do I remove RAVEN?", a: "Open the flasher, connect the goggles and click Remove RAVEN (under On the goggles). Then restart the goggles once (off and on): they are fully stock again. Your saved channels stay on the goggles in case you install RAVEN again." },
    { q: "Can I update the DJI firmware?", a: "Remove RAVEN before changing DJI firmware. Each model needs a specific firmware version. Check compatibility before updating." },
    {
      q: "What do I need on the goggles first?",
      a: ENABLE_N3
        ? `Nothing. The flasher tells the model from the goggles' own answers over USB and turns on ADB itself: on G3, and on N3 with firmware ${models.N3.firmware}. Both can install permanently or try a build in RAM; N3 (Early Alpha) also offers start-at-boot through its own boot chain, with SELinux left Enforcing. If tinkerglass or another mod is installed, the flasher says so and installs nothing until it is removed.`
        : `Nothing. The flasher turns on ADB itself on Goggles 3 and handles installation automatically. If tinkerglass or another mod is installed, the flasher says so and installs nothing until it is removed.`,
    },
    { q: "Does it change the goggles' system?", a: "No. RAVEN never writes the system partition. On G3 it installs in /vendor/raven and adds ANALOG to Select Aircraft; on N3 it keeps the package under /data/raven and flat /vendor/raven_* files, and starts its own analog view without adding a DJI menu entry. Failed starts roll back, and Remove RAVEN restores stock." },
    { q: "Windows: \"Unable to claim interface\"?", a: "The goggles' service interface still has the libusb-win32 driver (installed by DJI Assistant or an earlier Zadig use), and Chrome and Edge can only open WinUSB. Fix it once with Zadig (zadig.akeo.ie): Options → List All Devices, pick \"BULK Interface (Interface 4)\" (USB ID 2CA3 0020 04), choose WinUSB, click Replace Driver. Unplug the goggles, plug them in and connect again. DJI Assistant may need its own driver back later: put Interface 4 back to libusb-win32 in Zadig." },
    { q: "Can I use my phone?", a: "Not for installing: the flasher needs WebUSB on a computer (Chrome or Edge on Windows, macOS, Linux or ChromeOS)." },
    { q: "Can I fly digital again?", a: "Yes. For one flight: exit to digital from the RAVEN menu, or hold BACK while powering on to skip RAVEN for that boot. For good: remove RAVEN with the flasher (see How do I remove RAVEN?)." },
    { q: "Is it finished?", a: "It is young and under active development. Test builds are marked as such. Use it at your own risk." },
  ];
  const canFlash = !isMobile && hasWebUsb;
  const shots = [
    { src: "/screens/scan_result.webp", alt: "Scan result: spectrum and the strongest channels", t: "Band scan", d: "The whole 5.8 GHz band in seconds. Channels that really carry video are marked." },
    { src: "/screens/grid.webp", alt: "Channel grid with all bands", t: "Every channel", d: "All seven bands at a glance, tinted by the last scan. Pick one with the 5D button." },
    { src: "/screens/receiver.webp", alt: "Receiver settings", t: "Your picture, your way", d: "NTSC or PAL, and Auto, 4:3 or 16:9. Auto finds letterboxing by itself." },
    { src: "/screens/topbar.webp", alt: "Top bar with channel and signal over the video", t: "Top bar", d: "Channel, signal and lock over the video. On, off, or only after a change." },
  ];
</script>

<section class="hero" use:scrollProgress>
  <div class="bg" aria-hidden="true"></div>
  <div class="shade" aria-hidden="true"></div>
  <div class="wrap hero-in">
    <div class="copy">
      <img class="logo up" style="--d:0ms" src="/raven-logo-hero.png" alt="RAVEN" width="560" height="146" />
      <h1 class="up" style="--d:120ms">Analog FPV,<br /><span>inside</span> <i>your goggles.</i></h1>
      <p class="lead up" style="--d:220ms">Receive 5.8 GHz analog video with the radio already in your goggles. The flasher detects your model and firmware over USB.</p>
      <div class="chips up" style="--d:300ms">
        <a href="#how"><b>G3</b> Beta</a>
        {#if ENABLE_N3}<a class="alpha" href="#n3"><b>N3</b> Early Alpha</a>{/if}
      </div>
      <div class="ctas up" style="--d:380ms">
        {#if canFlash}
          <a class="btn red" href="/flasher" onclick={(e) => go("/flasher", e)}>Open the flasher</a>
        {:else}
          <span class="btn red off">Open the flasher on a computer</span>
        {/if}
        <a class="btn ghost" href="/#features" onclick={(e) => go("/#features", e)}>What it does</a>
      </div>
      {#if !canFlash}<p class="note">The flasher needs Chrome or Edge on a computer. You can read everything here on your phone.</p>{/if}
    </div>
    <div class="screen-wrap" use:tilt>
      <div class="screen">
        <img src="/screens/menu.webp" alt="RAVEN menu over live analog video in the goggles" width="1280" height="720" />
        <div class="glare"></div>
      </div>
    </div>
  </div>
</section>

{#if ENABLE_N3}<div id="n3" class="wrap"><N3Feedback /></div>{/if}

<section id="features" class="wrap sec demo-sec">
  <h2 use:reveal>See it in the goggles</h2>
  <div use:reveal={100}><MenuDemo /></div>
</section>

<section class="wrap sec showcase">
  {#each shots as s, i}
    <div class="row" class:flip={i % 2 === 1}>
      <figure class="shot slide" use:reveal><img src={s.src} alt={s.alt} loading="lazy" width="1280" height="720" /></figure>
      <div class="txt" use:reveal={120}><span class="num">0{i + 1}</span><h3>{s.t}</h3><p>{s.d}</p></div>
    </div>
  {/each}
</section>

<section class="wrap sec inside">
  <h2 use:reveal>Inside the Goggles 3 receiver</h2>
  <p class="sub" use:reveal={80}>Two chips that are already in your goggles do all the work. No extra hardware, no frame copies.</p>
  <Pipeline />
</section>

<section id="how" class="wrap sec">
  <h2 use:reveal>How to install on Goggles 3</h2>
  <ol class="steps">
    {#each steps as s, i}
      <li use:reveal={i * 110}><b>{i + 1}</b><div><h3>{s.t}</h3><p>{s.d}</p></div></li>
    {/each}
  </ol>
  <div class="need card" use:reveal>
    <h3>You need</h3>
    <ul>
      <li>DJI Goggles 3, stock firmware {models.G3.firmware}</li>
      <li>No other mods (tinkerglass isn't supported yet, coming later)</li>
      <li>A computer with Chrome or Edge (Windows: the goggles' Interface 4 on WinUSB, see the FAQ)</li>
      <li>A USB-C cable</li>
    </ul>
  </div>
  <div id="remove" class="need remove card" use:reveal>
    <h3>Remove RAVEN</h3>
    <ol>
      <li>Open the flasher and connect the goggles.</li>
      <li>Click <b>Remove RAVEN</b> (under <i>On the goggles</i>). Your saved channels are kept.</li>
      <li>Restart the goggles once (off and on). They are fully stock again.</li>
    </ol>
    <p>Only want digital for one flight? Exit to digital in the RAVEN menu, or hold BACK while powering on.</p>
  </div>
</section>

<section id="faq" class="wrap sec">
  <h2 use:reveal>Questions</h2>
  <div class="faq">
    {#each faq as f, i}
      <details use:reveal={(i % 2) * 80}><summary>{f.q}</summary><p>{f.a}</p></details>
    {/each}
  </div>
</section>

<section class="end" use:reveal>
  <div class="end-bg" aria-hidden="true"></div>
  <div class="wrap end-in">
    <img src="/raven-logo-hero.png" alt="" width="560" height="146" />
    <p>Fly analog on the goggles you already own.</p>
    {#if canFlash}
      <a class="btn red" href="/flasher" onclick={(e) => go("/flasher", e)}>Open the flasher</a>
    {:else}
      <p class="note">Open this page on a computer with Chrome or Edge to install RAVEN.</p>
    {/if}
    <p class="credit">Background photo by michasager on Pixabay</p>
  </div>
</section>

<style>
  .wrap{width:min(1180px,calc(100% - 40px));margin:0 auto}

  /* ---- hero: the README banner, live ---- */
  .hero{position:relative;overflow:hidden;min-height:min(820px,calc(100vh - 64px));display:flex;align-items:center;padding:64px 0 96px;--p:0}
  .bg{position:absolute;inset:-6% -2%;background:url(/feed.webp) center/cover;filter:saturate(1.1) brightness(.9);
    transform:translate3d(0,calc(var(--p) * 90px),0) scale(calc(1.06 + var(--p) * .06));will-change:transform}
  .shade{position:absolute;inset:0;background:
    linear-gradient(90deg,var(--bg) 0%,rgba(7,9,12,.95) 32%,rgba(7,9,12,.6) 55%,rgba(7,9,12,0) 78%),
    linear-gradient(0deg,var(--bg) 0%,rgba(7,9,12,0) 34%),
    radial-gradient(700px 380px at 12% 40%,rgba(237,1,1,.16),transparent 70%)}
  .hero-in{position:relative;display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);gap:48px;align-items:center}
  .copy{opacity:calc(1 - var(--p) * 1.4);transform:translate3d(0,calc(var(--p) * -40px),0)}
  .logo{display:block;width:min(500px,100%);height:auto;filter:drop-shadow(0 10px 30px rgba(0,0,0,.5))}
  h1{font-size:clamp(30px,3.8vw,54px);line-height:1.04;letter-spacing:-.025em;margin-top:34px;font-weight:800}
  h1 span{color:#ff2a2a}
  h1 i{font-style:normal;white-space:nowrap}
  .lead{color:#b8c0cc;font-size:clamp(16px,1.6vw,19px);line-height:1.55;max-width:520px;margin-top:18px}
  .chips{display:flex;flex-wrap:wrap;gap:10px;margin-top:26px}
  .chips a{padding:8px 15px;border-radius:999px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.16);font-size:14px;font-weight:600;color:#e8ecf2;backdrop-filter:blur(6px);text-decoration:none}
  .chips a:hover{border-color:currentColor}
  .chips b{color:var(--lock)}
  .chips .alpha b{color:var(--warn)}
  #n3{scroll-margin-top:96px;margin-top:24px}
  .ctas{display:flex;gap:12px;flex-wrap:wrap;margin-top:30px}
  .note{color:var(--faint);font-size:14px;margin-top:14px}

  .screen-wrap{perspective:1800px;--mx:0;--my:0}
  .screen{position:relative;border-radius:22px;overflow:hidden;
    box-shadow:0 50px 100px rgba(0,0,0,.75),0 0 0 1px rgba(255,255,255,.18),0 0 0 9px #05070a,0 0 0 10px rgba(255,255,255,.1);
    transform:rotateY(calc(-10deg + var(--mx) * 4deg + var(--p) * 10deg)) rotateX(calc(3deg - var(--my) * 3deg - var(--p) * 3deg)) translate3d(0,calc(var(--p) * 60px),0);
    transition:transform .25s ease-out;animation:screen-in 1.2s cubic-bezier(.2,.8,.2,1) .25s both}
  .screen img{display:block;width:100%;height:auto}
  .glare{position:absolute;inset:0;pointer-events:none;background:linear-gradient(115deg,rgba(255,255,255,.14) 0%,rgba(255,255,255,0) 38%);
    transform:translateX(calc(var(--mx) * 18px))}
  @keyframes screen-in{from{opacity:0;transform:rotateY(-26deg) rotateX(8deg) translate3d(80px,30px,0) scale(.92)}}

  .up{animation:up .9s cubic-bezier(.2,.8,.2,1) both;animation-delay:var(--d)}
  @keyframes up{from{opacity:0;transform:translateY(24px)}}


  /* ---- reveal on scroll (motion.ts adds .rv, then .in) ---- */
  :global(.rv){opacity:0;transform:translateY(34px);transition:opacity .8s cubic-bezier(.2,.8,.2,1),transform .8s cubic-bezier(.2,.8,.2,1);transition-delay:var(--rv-delay,0ms)}
  :global(.rv.in){opacity:1;transform:none}
  .slide:global(.rv){transform:translateX(-60px) rotateY(8deg) scale(.96)}
  .flip .slide:global(.rv){transform:translateX(60px) rotateY(-8deg) scale(.96)}
  .slide:global(.rv.in){transform:none}

  /* ---- sections ---- */
  .btn{display:inline-flex;align-items:center;justify-content:center;min-height:52px;padding:0 24px;border-radius:12px;font-weight:700;font-size:16px;text-decoration:none;color:#fff;border:1px solid var(--line);background:var(--cell);transition:transform .2s,filter .2s,border-color .2s}
  .btn:hover{border-color:rgba(255,255,255,.25);transform:translateY(-2px)}
  .btn.red{background:var(--red);border-color:var(--red);box-shadow:0 10px 30px rgba(237,1,1,.35)}
  .btn.red:hover{filter:brightness(1.1)}
  .btn.ghost{background:rgba(255,255,255,.06);backdrop-filter:blur(6px)}
  .btn.off{opacity:.55;cursor:default}
  .sec{padding:72px 0}
  .demo-sec{padding-top:24px}
  h2{font-size:clamp(28px,3.6vw,40px);letter-spacing:-.015em;margin-bottom:28px}
  h2:before{content:"";display:block;width:36px;height:3px;background:var(--red);border-radius:2px;margin-bottom:14px}
  .sub{color:var(--muted);font-size:17px;line-height:1.55;max-width:680px;margin:-10px 0 30px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:22px}
  .card h3{font-size:17px}

  .showcase{display:flex;flex-direction:column;gap:64px;overflow-x:clip}
  .row{display:grid;grid-template-columns:1.5fr 1fr;gap:48px;align-items:center;perspective:1400px}
  .row.flip{grid-template-columns:1fr 1.5fr}
  .row.flip .shot{order:2}
  .shot{border-radius:18px;overflow:hidden;border:1px solid var(--line);background:#000;box-shadow:0 30px 80px rgba(0,0,0,.55);margin:0}
  .shot img{display:block;width:100%;height:auto}
  .num{color:var(--red);font-weight:800;font-size:14px;letter-spacing:.14em}
  .txt h3{font-size:clamp(24px,2.6vw,32px);letter-spacing:-.01em;margin-top:8px}
  .txt p{color:var(--muted);font-size:17px;line-height:1.6;margin-top:12px}


  .steps{list-style:none;padding:0;display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
  .steps li{display:flex;gap:16px;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:22px}
  .steps b{flex:none;width:36px;height:36px;border-radius:50%;background:var(--red);display:grid;place-items:center;font-size:15px;box-shadow:0 0 0 6px rgba(237,1,1,.14)}
  .steps h3{font-size:17px}
  .steps p{color:var(--muted);font-size:15px;line-height:1.5;margin-top:6px}
  .need{margin-top:14px}
  .need ul{list-style:none;padding:0;display:flex;flex-wrap:wrap;gap:10px 28px;margin-top:12px;color:var(--muted);font-size:15px}
  .need li:before{content:"✓";color:var(--lock);font-weight:700;margin-right:8px}
  .remove ol{padding-left:22px;margin:12px 0 10px;color:var(--muted);font-size:15px;line-height:1.7}
  .remove ol b{color:var(--text)}
  .remove li:before{content:none}
  .remove p{color:var(--muted);font-size:14px;margin:0}
  .faq{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  details{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 20px;transition:border-color .3s}
  details[open]{border-color:rgba(237,1,1,.35)}
  summary{cursor:pointer;font-weight:600;font-size:16px;list-style:none;display:flex;justify-content:space-between;gap:12px}
  summary::-webkit-details-marker{display:none}
  summary:after{content:"+";color:var(--red);font-weight:800;transition:transform .3s}
  details[open] summary:after{transform:rotate(45deg)}
  details p{color:var(--muted);font-size:15px;line-height:1.55;margin-top:10px}

  .end{position:relative;overflow:hidden;margin-top:40px;padding:110px 0 120px;text-align:center}
  .end-bg{position:absolute;inset:0;background:url(/feed.webp) center 70%/cover;filter:brightness(.55) saturate(1.1)}
  .end-bg:after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,var(--bg) 0%,rgba(7,9,12,.35) 40%,rgba(7,9,12,.35) 60%,var(--bg) 100%)}
  .end-in{position:relative;display:flex;flex-direction:column;align-items:center;gap:22px}
  .end img{width:min(380px,80%);height:auto}
  .end p{font-size:clamp(18px,2vw,22px);color:#e8ecf2}
  .end .credit{font-size:12px;color:rgba(255,255,255,.45);margin-top:8px}

  @media (max-width:1000px){.shade{background:linear-gradient(180deg,rgba(7,9,12,.92) 0%,rgba(7,9,12,.8) 55%,rgba(7,9,12,.35) 80%,var(--bg) 100%)}.hero-in{grid-template-columns:minmax(0,1fr)}.screen-wrap{max-width:720px}}
  @media (max-width:860px){.row,.row.flip{grid-template-columns:minmax(0,1fr);gap:20px}.row.flip .shot{order:0}.faq{grid-template-columns:1fr}.steps{grid-template-columns:1fr}}
  @media (max-width:720px){.hero{padding:40px 0 80px;min-height:0}.sec{padding:48px 0}.btn{width:100%}.ctas{flex-direction:column}}
  @media (prefers-reduced-motion:reduce){.up,.screen{animation:none}.screen{transition:none}}
</style>
