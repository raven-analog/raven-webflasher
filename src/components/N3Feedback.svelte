<script lang="ts">
  import { models } from "../lib/models.ts";
</script>

<section class="alpha" aria-label="N3 early alpha">
  <h3>Goggles N3 <span>{models.N3.stage}</span></h3>
  <p class="down"><strong>N3 isn’t working right now.</strong> On firmware {models.N3.firmware} the goggles keep SELinux in Enforcing mode with no permissive toggle, so RAVEN can’t bring the analog stream up yet. There’s nothing to flash to an N3 at the moment — we’re working on it.</p>
  <p>We’re testing analog video on firmware {models.N3.firmware} in RAM. Powering off ends the session. Video may stutter or lose colour, especially with a weak signal.</p>
  <p>The web flasher reads your model and firmware over ADB, turning ADB on itself on firmware {models.N3.firmware}, then disconnects. N3 installation is unavailable.</p>
  <p>Testing an N3? Tell us your firmware, whether you used PAL or NTSC, and what you saw. A short video helps.</p>
  <a href="https://github.com/raven-analog/raven/issues/new?title=N3%20video%20feedback" target="_blank" rel="noreferrer">Help us improve N3 ↗</a>
</section>

<style>
  .alpha{border:1px solid #ffb02042;border-radius:16px;background:#ffb02008;padding:clamp(18px,3vw,26px)}
  h3{display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:20px}
  span{font-size:13px;font-weight:700;color:var(--warn);padding:4px 10px;border-radius:99px;background:#ffb02018}
  p{color:var(--muted);max-width:70ch;line-height:1.55;margin-top:10px;font-size:15px}
  p.down{color:var(--text);border:1px solid #ed010142;border-left:3px solid var(--red);border-radius:10px;background:#ed010108;padding:12px 14px}
  p.down strong{color:var(--red)}
  a{display:inline-block;margin-top:16px;font-weight:700;color:var(--text);text-decoration:underline;text-underline-offset:4px}
</style>
