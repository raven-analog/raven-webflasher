// ADB over WebUSB to the goggles, with ya-webadb (MIT, https://github.com/yume-chan/ya-webadb).
import { Adb, AdbDaemonTransport, type AdbCredentialStore } from "@yume-chan/adb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { AdbDaemonWebUsbDevice, AdbDaemonWebUsbDeviceManager } from "@yume-chan/adb-daemon-webusb";
import { ReadableStream } from "@yume-chan/stream-extra";
import { DJI_VID } from "./usb-enable.ts";

const FILTERS = [{ vendorId: DJI_VID, classCode: 0xff, subclassCode: 0x42, protocolCode: 1 }] as const;

/** Optional overrides (tests run the same code from Node with another WebUSB and key store). */
export interface AdbOpts { usb?: USB; credentials?: AdbCredentialStore }

function manager(o: AdbOpts = {}) {
  if (o.usb) return new AdbDaemonWebUsbDeviceManager(o.usb);
  const m = AdbDaemonWebUsbDeviceManager.BROWSER;
  if (!m) throw new Error("WebUSB is not available in this browser (use Chrome or Edge)");
  return m;
}

export class NoAdbError extends Error {}

export interface Shell { out: string; code: number }

export class GogglesAdb {
  adb: Adb;
  usb: USBDevice;
  private constructor(adb: Adb, usb: USBDevice) { this.adb = adb; this.usb = usb; }

  /** A goggles already allowed for this site (no click), or the browser's picker. */
  static async open(pick: boolean, o: AdbOpts = {}): Promise<GogglesAdb> {
    const usb = manager(o);
    const d = pick ? await usb.requestDevice({ filters: [...FILTERS] })
      : (await usb.getDevices({ filters: [...FILTERS] }))[0];
    if (!d) throw new NoAdbError("No goggles with ADB found. Click “Connect goggles” again.");
    let conn;
    try { conn = await d.connect(); } catch (e) {
      if (e instanceof AdbDaemonWebUsbDevice.DeviceBusyError)
        throw new Error("Another program is using the goggles' ADB. Close it (run `adb kill-server`, close Android Studio or scrcpy, or another tab with this page), then connect again.");
      throw e;
    }
    const transport = await AdbDaemonTransport.authenticate({
      serial: d.serial, connection: conn, credentialStore: o.credentials ?? new AdbWebCredentialStore("RAVEN Flasher"),
    });
    return new GogglesAdb(new Adb(transport), d.raw);
  }

  /** Run a shell command; returns its output and exit code. */
  async sh(cmd: string): Promise<Shell> {
    const mark = "__RAVEN_RC=";
    const t = await this.adb.subprocess.noneProtocol.spawnWaitText(`${cmd}; echo ${mark}$?`);
    const i = t.lastIndexOf(mark);
    if (i < 0) return { out: t, code: -1 };
    return { out: t.slice(0, i), code: Number(t.slice(i + mark.length).trim()) };
  }

  async push(path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    const sync = await this.adb.sync();
    try {
      await sync.write({ filename: path, file: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(data); c.close(); } }), permission: mode });
    } finally { await sync.dispose(); }
  }

  async close() { try { await this.adb.close(); } catch { /* gone */ } }
}
