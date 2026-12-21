// ADB over WebUSB to the goggles, with ya-webadb (MIT, https://github.com/yume-chan/ya-webadb).
import { Adb, AdbDaemonTransport, type AdbCredentialStore } from "@yume-chan/adb";
import AdbWebCredentialStore from "@yume-chan/adb-credential-web";
import { AdbDaemonWebUsbDevice, AdbDaemonWebUsbDeviceManager, matchFilters } from "@yume-chan/adb-daemon-webusb";
import { ReadableStream } from "@yume-chan/stream-extra";
import { DJI_VID } from "./usb-enable.ts";

const FILTERS = [{ vendorId: DJI_VID, classCode: 0xff, subclassCode: 0x42, protocolCode: 1 }] as const;

/** Optional overrides (tests run the same code from Node with another WebUSB and key store). */
export interface AdbOpts { usb?: USB; credentials?: AdbCredentialStore }

function webusb(o: AdbOpts = {}): USB {
  if (o.usb) return o.usb;
  const usb = typeof navigator === "undefined" ? undefined : navigator.usb;
  if (!usb) throw new Error("WebUSB is not available in this browser (use Chrome or Edge)");
  return usb;
}

/** The goggles from the browser's picker, ADB on or off; undefined when the picker was dismissed.
 *  (ya-webadb's own picker only lists devices with ADB on.) */
export async function pickGoggles(o: AdbOpts = {}): Promise<USBDevice | undefined> {
  try { return await webusb(o).requestDevice({ filters: [{ vendorId: DJI_VID }] }); }
  catch (e) { if ((e as { name?: unknown } | null)?.name === "NotFoundError") return undefined; throw e; }
}

/** ADB on a USB device the page holds: undefined when it has no ADB interface. */
export const adbDevice = (d: USBDevice, o: AdbOpts = {}): AdbDaemonWebUsbDevice | undefined => {
  const i = matchFilters(d, [...FILTERS]);
  return i ? new AdbDaemonWebUsbDevice(d, i, webusb(o)) : undefined;
};

export interface Upload { path: string; data: Uint8Array; mode: number }
export interface Shell { out: string; code: number }

export class GogglesAdb {
  adb: Adb;
  usb: USBDevice;
  private constructor(adb: Adb, usb: USBDevice) { this.adb = adb; this.usb = usb; }

  /** Open ADB on a goggles; throws when another program uses its ADB interface. */
  static async on(d: AdbDaemonWebUsbDevice, o: AdbOpts = {}): Promise<GogglesAdb> {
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

  /** A goggles with ADB that this site may already open (no click); undefined when there is none. */
  static async allowed(o: AdbOpts = {}): Promise<GogglesAdb | undefined> {
    const d = (await new AdbDaemonWebUsbDeviceManager(webusb(o)).getDevices({ filters: [...FILTERS] }))[0];
    return d ? GogglesAdb.on(d, o) : undefined;
  }

  /** Run a shell command; returns its output and exit code. `timeoutMs` lets a fire-and-forget
   *  command (a background launch that keeps the shell's stream open) count as done. */
  async sh(cmd: string, timeoutMs = 0): Promise<Shell> {
    const mark = "__RAVEN_RC=";
    // A command whose last job is backgrounded ends with `&`; appending `;` there is a syntax
    // error ("unexpected ';'"), so start the exit-code echo on a new line in that case.
    const sep = /&\s*$/.test(cmd) ? "\n" : "; ";
    let p = this.adb.subprocess.noneProtocol.spawnWaitText(`${cmd}${sep}echo ${mark}$?`);
    if (timeoutMs > 0) {
      // A rejected spawn must not look like a successful command: report it and fail.
      let rejected: unknown;
      p = p.catch((e) => { rejected = e; return `${mark}0`; });
      const t = await Promise.race([
        p,
        new Promise<string>((resolve) => setTimeout(() => resolve(`${mark}0`), timeoutMs)),
      ]);
      if (rejected) return { out: `spawn failed: ${rejected instanceof Error ? rejected.message : String(rejected)}`, code: -1 };
      const i = t.lastIndexOf(mark);
      return i < 0 ? { out: t, code: -1 } : { out: t.slice(0, i), code: Number(t.slice(i + mark.length).trim()) };
    }
    const t = await p;
    const i = t.lastIndexOf(mark);
    if (i < 0) return { out: t, code: -1 };
    return { out: t.slice(0, i), code: Number(t.slice(i + mark.length).trim()) };
  }

  async push(path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    await this.pushMany([{ path, data, mode }]);
  }

  /** Reuse one sync socket. Each SEND must finish before the next one starts. */
  async pushMany(files: Upload[], sent?: (bytes: number) => void): Promise<void> {
    const sync = await this.adb.sync();
    try {
      for (const { path, data, mode } of files) {
        const file = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(data); c.close(); } });
        await sync.write({ filename: path, file, permission: mode });
        sent?.(data.byteLength);
      }
    } finally { await sync.dispose(); }
  }

  async close() { try { await this.adb.close(); } catch { /* gone */ } }
}
