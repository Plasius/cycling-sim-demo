// Shared Bluetooth helpers, plus heart rate monitors and cadence sensors.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const bluetoothSupported = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;

// Each kind of device is remembered under its own key, so the app can reconnect to it next time.
export function recall(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
export function remember(key, device) {
  try { localStorage.setItem(key, JSON.stringify({ id: device.id, name: device.name })); } catch { /* storage unavailable */ }
}

// Adds a notification listener once per characteristic, so reconnecting never doubles up the handling.
export function listen(ch, handler) {
  if (ch._handler) ch.removeEventListener('characteristicvaluechanged', ch._handler);
  ch._handler = handler;
  ch.addEventListener('characteristicvaluechanged', handler);
}

// One connection attempt at a time per device, given up after 20 seconds. Giving up also cancels the Bluetooth link:
// otherwise the hung attempt stays alive underneath the next one and neither gets through. Resolves true if connected.
export function connectOnce(device, open, isConnected) {
  if (isConnected()) return Promise.resolve(true);
  if (device._opening) return device._opening;
  // Failures are written to the diagnostics log, once per new reason, so a device that never joins can be explained.
  const failed = (reason) => {
    if (device._reason !== reason) {
      device._reason = reason;
      fetch('/log', { method: 'POST', body: JSON.stringify({ at: new Date().toISOString(), type: 'connect failed', device: device.name, error: reason }) }).catch(() => {});
    }
    return false;
  };
  let done = false;
  device._opening = Promise.race([
    open(device).then(() => { done = true; device._reason = ''; return true; }),
    sleep(20000).then(() => {
      if (done || isConnected()) return true;
      failed(`no answer within 20 seconds${device._step ? ` (stuck at: ${device._step})` : ''}`);
      device.gatt?.disconnect();
      return false;
    }),
  ]).catch((err) => { done = true; return failed(`${err.name}: ${err.message}`); }).finally(() => { device._opening = null; });
  return device._opening;
}

// Keeps a device connected for as long as the user wants it: after a drop it retries every few seconds, and
// where Chrome can tell, connects the moment the device advertises again (a sleeping Click woken by a press).
// `onDrop` lets the device show that it is reconnecting.
export function keepConnected(device, open, isConnected, wanted, onDrop) {
  if (device._kept) return;
  device._kept = true;
  const attempt = () => { if (wanted() && !isConnected()) connectOnce(device, open, isConnected); };
  device.addEventListener('gattserverdisconnected', () => { onDrop(); setTimeout(attempt, 800); });
  if (device.watchAdvertisements) {
    device.addEventListener('advertisementreceived', attempt);
    device.watchAdvertisements().catch(() => {});
  }
  setInterval(attempt, 4000);
}

// Reconnects a remembered device without the picker (where Chrome keeps Bluetooth permissions): tries straight
// away, and also keeps listening for it, connecting the moment it advertises, for example when a sleeping Click
// is woken by a button press. Resolves true if it is connected now.
export async function reconnect(key, open, isConnected) {
  if (!navigator.bluetooth?.getDevices) return false;
  const known = recall(key);
  if (!known) return false;
  const devices = await navigator.bluetooth.getDevices();
  const device = devices.find((d) => d.id === known.id) || devices.find((d) => d.name === known.name);
  if (!device) return false;
  const attempt = () => connectOnce(device, open, isConnected);
  if (!device._listening && device.watchAdvertisements) {
    device._listening = true;
    device.addEventListener('advertisementreceived', () => { if (!isConnected()) attempt(); });
    try { await device.watchAdvertisements(); } catch { device._listening = false; }
  }
  return attempt();
}

// What this browser allows for reconnecting without the picker, for diagnostics.
export async function bluetoothCapabilities() {
  const b = navigator.bluetooth;
  if (!b) return { bluetooth: false };
  let remembered = null;
  try { remembered = b.getDevices ? (await b.getDevices()).map((d) => d.name || d.id) : null; } catch (err) { remembered = `error: ${err.message}`; }
  return { bluetooth: true, getDevices: !!b.getDevices, remembered, watchAdvertisements: typeof BluetoothDevice !== 'undefined' && 'watchAdvertisements' in BluetoothDevice.prototype };
}

// Base for simple notify-only sensors. Subclasses set `service`, `characteristic`, `key` and `parse()`.
class Sensor {
  constructor() {
    this.connected = false;
    this.name = '';
    this.value = null;
    this.at = 0;
    this.onchange = () => {};
    this._wanted = false;
  }
  get remembered() { return recall(this.key); }
  get fresh() { return this.connected && performance.now() - this.at < 4000; }

  async connect() {
    const device = await navigator.bluetooth.requestDevice({ filters: [{ services: [this.service] }] });
    await this._open(device);
  }
  async resume() {
    return this.connected || reconnect(this.key, (d) => this._open(d), () => this.connected);
  }
  async _open(device) {
    keepConnected(device, (d) => this._open(d), () => this.connected, () => this._wanted, () => { this.connected = false; this.onchange(); });
    const server = await device.gatt.connect();
    const ch = await (await server.getPrimaryService(this.service)).getCharacteristic(this.characteristic);
    listen(ch, (e) => { this.parse(e.target.value); this.at = performance.now(); });
    await ch.startNotifications();
    this.name = device.name || this.label;
    remember(this.key, device);
    this.connected = this._wanted = true;
    this.onchange();
  }
}

// Heart Rate Measurement: flags byte; bit 0 says whether the value is 8 or 16 bits.
export class HeartRate extends Sensor {
  constructor() { super(); Object.assign(this, { service: 'heart_rate', characteristic: 'heart_rate_measurement', key: 'device-hr', label: 'Heart rate monitor' }); }
  parse(dv) { this.value = dv.getUint8(0) & 1 ? dv.getUint16(1, true) : dv.getUint8(1); }
}

// Cycling Speed and Cadence: cadence comes from crank revolutions and the time of the last one (1/1024 s).
export class CadenceSensor extends Sensor {
  constructor() {
    super();
    Object.assign(this, { service: 'cycling_speed_and_cadence', characteristic: 'csc_measurement', key: 'device-cadence', label: 'Cadence sensor' });
    this._last = null;
    this._still = 0;
  }
  parse(dv) {
    const flags = dv.getUint8(0);
    let o = 1;
    if (flags & 1) o += 6; // wheel data
    if (!(flags & 2) || o + 4 > dv.byteLength) return;
    const revs = dv.getUint16(o, true), time = dv.getUint16(o + 2, true);
    if (this._last && time !== this._last.time) {
      const rpm = (((revs - this._last.revs) & 0xffff) / (((time - this._last.time) & 0xffff) / 1024)) * 60;
      if (rpm >= 0 && rpm < 220) this.value = rpm;
      this._still = 0;
    } else if (this._last && ++this._still > 3) this.value = 0; // no new revolution for a few messages: stopped
    this._last = { revs, time };
  }
}
