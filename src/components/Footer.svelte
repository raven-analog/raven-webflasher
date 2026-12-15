<script lang="ts">
  import { ENABLE_N3 } from "../lib/models.ts";
  const SOURCE = "https://github.com/raven-analog/raven-webflasher";
  const title = ENABLE_N3 ? "RAVEN — Analog FPV for G3 and N3" : "RAVEN — Analog FPV for G3";
</script>

<footer class="foot">
  <span>{title} · made by StanW and Twotoz</span>
  <span>Installer and runtime based on <a href="https://github.com/tinkerglass-org/tinkerglass" target="_blank" rel="noreferrer">tinkerglass</a> (toolya — <a href="https://toolya.dev" target="_blank" rel="noreferrer">https://toolya.dev</a>)</span>
  <span class="r"><a href={SOURCE} target="_blank" rel="noreferrer">Source</a> · Not affiliated with DJI. DJI is a trademark of SZ DJI Technology Co., Ltd.</span>
</footer>

<style>
  .foot{border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:6px 20px;padding:16px max(20px,env(safe-area-inset-left)) max(16px,env(safe-area-inset-bottom));font-size:12px;color:var(--faint)}
  .r{margin-left:auto}
  @media (max-width:720px){.r{margin-left:0}}
</style>
