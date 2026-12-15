<script lang="ts">
  import { route } from "./lib/route.svelte.ts";
  import Header from "./components/Header.svelte";
  import Footer from "./components/Footer.svelte";
  import Landing from "./pages/Landing.svelte";
  import Flasher from "./pages/Flasher.svelte";
  import Unsupported from "./pages/Unsupported.svelte";
  import { hasWebUsb, isMobile } from "./lib/env.ts";
  import { ENABLE_N3 } from "./lib/models.ts";

  const flasher = $derived(route.path.replace(/\/+$/, "") === "/flasher");
  const siteTitle = ENABLE_N3 ? "RAVEN — Analog FPV for G3 and N3" : "RAVEN — Analog FPV for G3";
  $effect(() => { document.title = flasher ? "RAVEN Flasher" : siteTitle; });
</script>

<div class="page">
  <Header {flasher} />
  <main>
    {#if !flasher}
      <Landing />
    {:else if isMobile || !hasWebUsb}
      <Unsupported mobile={isMobile} />
    {:else}
      <Flasher />
    {/if}
  </main>
  <Footer />
</div>

<style>
  .page{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column}
  main{flex:1}
</style>
