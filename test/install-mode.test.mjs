// The install-mode checker: standalone vs blocked, from the goggles' answers to PROBE.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProbe, classify } from "../src/lib/install-mode.ts";

const raven = '{"ok":true,"installed":true,"version":"0.1.00","dir":"v0.1.00-1805ada0","mods":[],"tree":null,"ram":false,"session":{"running":true,"info":"mode=boot","health":null}}';
const tg = '{"ok":true,"installed":true,"version":"0.3.0","session":{"running":false,"info":null,"health":null}}';
const out = ({ r = null, t = null, usb = "adb", partial = false, natDir = false, natRun = false, preload = "", programs = "", bootCmd = "" } = {}) =>
  `${r === null ? "@@RAVEN_OFF" : `@@RAVEN_ON\n${r}`}\n${t === null ? "@@TG_OFF" : `@@TG_ON\n${t}`}\n` +
  `${partial ? "@@PARTIAL\n" : ""}@@USB\n${usb}\n` +
  `${natDir ? "@@NAT_DIR\n" : ""}${natRun ? "@@NAT_RUNNING\n" : ""}` +
  `@@PRELOAD\n${preload}\n@@PROGRAMS\n${programs}\n@@BOOTCMD\n${bootCmd}\n@@END\n`;
const run = (o) => classify(parseProbe(out(o)));

test("clean goggles: standalone", () => {
  assert.deepEqual(run(), { route: "standalone" });
});

test("RAVEN already there: standalone (install again, update, remove)", () => {
  assert.deepEqual(run({ r: raven }), { route: "standalone" });
  const p = parseProbe(out({ r: raven }));
  assert.equal(p.raven.status.version, "0.1.00");
  assert.equal(p.tinkerglass.present, false);
});

test("a RAVEN install that doesn't answer or is damaged: standalone with a note (installing repairs it)", () => {
  const a = run({ r: "Segmentation fault" });
  assert.equal(a.route, "standalone"); assert.match(a.note, /did not answer/);
  const b = run({ r: '{"ok":true,"installed":false,"index_error":"sdk 2"}' });
  assert.equal(b.route, "standalone"); assert.match(b.note, /damaged/);
});

test("tinkerglass installed: blocked, with its version", () => {
  const m = run({ t: tg });
  assert.equal(m.route, "blocked");
  assert.match(m.reason, /tinkerglass 0\.3\.0/);
  assert.match(m.reason, /coming later/);
  assert.equal(run({ t: tg, r: raven }).route, "blocked");
  assert.equal(run({ t: "garbage" }).route, "blocked");
});

test("natartos: blocked only while it runs; its files alone are a note", () => {
  assert.equal(run({ natDir: true, natRun: true }).route, "blocked");
  const m = run({ natDir: true });
  assert.equal(m.route, "standalone"); assert.match(m.note, /natartos/);
});

test("markers don't match each other", () => {
  const p = parseProbe(out());
  assert.equal(p.raven.present, false);
  assert.equal(p.tinkerglass.present, false);
  assert.equal(p.natartos.present, false);
});

test("any other mod blocks: a foreign preload, programs from writable storage, a foreign boot command", () => {
  const a = run({ preload: "LD_PRELOAD=/data/local/tmp/hook.so" });
  assert.equal(a.route, "blocked"); assert.match(a.reason, /hook\.so/); assert.match(a.reason, /fully stock goggles only/);
  const b = run({ programs: "/data/local/tmp/fpvd\n/cache/x" });
  assert.equal(b.route, "blocked"); assert.match(b.reason, /fpvd/);
  const c = run({ bootCmd: "/data/other/start.sh; : upgrade_test" });
  assert.equal(c.route, "blocked"); assert.match(c.reason, /boot command/);
});

test("RAVEN's own preload, programs and boot command are fine", () => {
  const m = run({ r: raven,
    preload: "LD_PRELOAD=/vendor/raven/current/lib/loader.so:/vendor/raven/current/core/display.so",
    programs: "/data/raven/stage/files/bin/tgd",
    bootCmd: "/system/bin/setprop ctl.loadrc /vendor/raven/current/boot.rc; /system/bin/setprop dji.raven.boot 1; : upgrade_test" });
  assert.deepEqual(m, { route: "standalone" });
  // N3 hidden UI helper and flat /vendor payload are RAVEN's own too
  assert.deepEqual(run({ preload: "LD_PRELOAD=/vendor/n3_hide_gui.so", programs: "/vendor/raven_bin_tgd",
    bootCmd: "/system/bin/sh /data/raven/cache_boot.sh # upgrade_test" }), { route: "standalone" });
  // a block without the marker is never run by the stock reader
  assert.equal(run({ bootCmd: "leftover junk" }).route, "standalone");
  const p = parseProbe(out({ preload: "LD_PRELOAD=/a.so:/b.so" }));
  assert.deepEqual(p.preload, ["/a.so", "/b.so"]);
});

test("tinkerglass #153: USB stays active after tgd disappears, even during a RAVEN update", () => {
  for (const usb of ["tinkerglass", "adb\r\ntinkerglass,adb", "adb\nadb\nrunning", "restarting"]) {
    const m = run({ usb, r: raven });
    assert.equal(m.route, "blocked");
    assert.match(m.reason, /USB.*Power/);
  }
  assert.equal(run({ usb: "adb\nadb\nstopped" }).route, "standalone");
});

test("incomplete uninstall and interrupted checks block installation", () => {
  assert.match(run({ partial: true }).reason, /incomplete/);
  assert.equal(classify(parseProbe(out().split("@@END")[0])).route, "blocked");
  assert.equal(classify(parseProbe("")).route, "blocked");
});
