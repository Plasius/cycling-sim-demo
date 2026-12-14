// Zwift's own Bluetooth protocol, used by Zwift Click / Play / Ride controllers and by "Zwift Ready" trainers
// (Zwift Hub, and trainers sold with the Zwift Cog such as the Van Rysel D100).
// Byte layouts follow the open-source projects vshift and zwiftplay; Zwift does not publish them.
import { field, decode, bytesOf, hex } from './protobuf.js';
import { sleep, recall, remember, reconnect, keepConnected, listen } from './sensors.js';

export const ZWIFT_SERVICE = '00000001-19ca-4651-86e5-fa29dcdd09d1';
export const ZWIFT_SERVICE_SHORT = 0xfc82; // newer firmware advertises this instead
const ASYNC = '00000002-19ca-4651-86e5-fa29dcdd09d1'; // notify: riding data, button presses
const SYNC_RX = '00000003-19ca-4651-86e5-fa29dcdd09d1'; // write: commands
const SYNC_TX = '00000004-19ca-4651-86e5-fa29dcdd09d1'; // indicate: replies
export const ZWIFT_COMPANY = 0x094a; // Bluetooth manufacturer id
const RIDE_ON = [0x52, 0x69, 0x64, 0x65, 0x4f, 0x6e]; // "RideOn"

export const isRideOn = (bytes) => bytes.length >= 6 && RIDE_ON.every((b, i) => bytes[i] === b);

// Opens the Zwift service on a connected device. Returns its three characteristics, or null if it has none.
export async function openZwift(server) {
  for (const uuid of [ZWIFT_SERVICE, ZWIFT_SERVICE_SHORT]) {
    try {
      const s = await server.getPrimaryService(uuid);
      const [async, rx, tx] = await Promise.all([s.getCharacteristic(ASYNC), s.getCharacteristic(SYNC_RX), s.getCharacteristic(SYNC_TX)]);
      return { async, rx, tx, uuid: typeof uuid === 'number' ? 'fc82' : '19ca' };
    } catch { /* try the other form */ }
  }
  return null;
}

export function writeTo(ch, bytes) {
  const data = new Uint8Array(bytes);
  return ch.properties.write ? ch.writeValueWithResponse(data) : ch.writeValueWithoutResponse(data);
}

// Messages for a Zwift Ready trainer. Every message starts with an opcode byte; the rest is protobuf.
export const hub = {
  rideOn: [...RIDE_ON, 0x02, 0x01],
  init: [0x41, 0x08, 0x05],
  deviceInfo: [0x00, 0x08, 0x00],
  // Virtual gear: the trainer works out resistance itself from this ratio, the grade and the weights.
  gear: (ratio, bikeKg, riderKg) => [0x04, ...field.msg(5, [
    ...field.uint(2, Math.round(ratio * 10000)),
    ...(bikeKg ? field.uint(4, Math.round(bikeKg * 100)) : []),
    ...(riderKg ? field.uint(5, Math.round(riderKg * 100)) : []),
  ])],
  simulation: (gradePct, crr = 0.004, cwa = 0.51) => [0x04, ...field.msg(4, [
    ...field.sint(1, 0), ...field.sint(2, Math.round(gradePct * 100)),
    ...field.uint(3, Math.round(cwa * 10000)), ...field.uint(4, Math.round(crr * 100000)),
  ])],
  targetPower: (watts) => [0x04, ...field.uint(3, Math.round(watts))],
};

// Riding data from a Zwift Ready trainer: opcode 0x03, then power, cadence, speed (km/h × 100) and heart rate.
export function ridingData(bytes) {
  if (bytes[0] !== 0x03) return null;
  const f = decode(bytes, 1);
  return { power: f[1]?.[0] ?? 0, cadence: f[2]?.[0] ?? 0, speedKmh: (f[3]?.[0] ?? 0) / 100, heartRate: f[4]?.[0] ?? 0 };
}

// Button bits on Click v2 and Zwift Ride (opcode 0x23). A bit is 0 while its button is held.
// On a Click v2 each pod has a single button: the right pod (+, harder) clears 0x1000 and the left pod (−, easier)
// clears 0x0100. Both pods report each other's presses too. Checked against a real Click v2 on 2026-11-22.
const UP_BITS = 0x1000 | 0x0002; // right pod, or navigation up on a Zwift Ride
const DOWN_BITS = 0x0100 | 0x0200 | 0x2000 | 0x0008; // left pod, the other shift-down bits, navigation down

// Zwift Click (both versions), Zwift Ride and, partly, Zwift Play controllers.
export class ZwiftController {
  // `key` keeps each Click v2 pod remembered separately; they pair as two devices.
  constructor(key = 'device-controller') {
    this.key = key;
    this.connected = false;
    this.name = '';
    this.kind = ''; // what the button messages showed it to be
    this.status = '';
    this.presses = 0;
    this.lastPress = '';
    this.debug = {};
    this.onshift = () => {};
    this.onraw = () => {}; // every message that is not an idle heartbeat, for diagnostics
    this.onchange = () => {};
    this._held = { up: false, down: false };
    this._wanted = false;
    this._v2 = false;
    this._timers = [];
  }

  get remembered() { return recall(this.key); }

  async connect() {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'Zwift Click' }, { namePrefix: 'Zwift Play' }, { namePrefix: 'Zwift Ride' }, { namePrefix: 'Zwift SF2' },
        { manufacturerData: [{ companyIdentifier: ZWIFT_COMPANY }] }],
      optionalServices: [ZWIFT_SERVICE, ZWIFT_SERVICE_SHORT],
    });
    await this._open(device);
  }

  async resume() {
    return this.connected || reconnect(this.key, (d) => this._open(d), () => this.connected);
  }

  async _open(device) {
    keepConnected(device, (d) => this._open(d), () => this.connected, () => this._wanted, () => {
      this.connected = false;
      this._stopTimers();
      this.status = 'Reconnecting… press a button on it if it has gone to sleep.';
      this.onchange();
    });
    const server = await device.gatt.connect();
    const z = await openZwift(server);
    if (!z) throw new Error('this device has no Zwift controller service');
    this._z = z;
    this.debug.service = z.uuid;
    listen(z.async, (e) => this._frame(bytesOf(e.target.value), e.target.value));
    listen(z.tx, (e) => this._reply(bytesOf(e.target.value), e.target.value));
    await z.async.startNotifications();
    await z.tx.startNotifications();
    this.name = device.name || 'Zwift controller';
    remember(this.key, device);
    this.connected = this._wanted = true;
    this.status = this.presses ? '' : 'Connected. Press + or − to test.';
    this.onchange();

    // Handshake. The original Click answers plain "RideOn"; Click v2 pods need a longer start sequence.
    this._replied = false;
    await writeTo(z.rx, RIDE_ON);
    await sleep(1200);
    if (!this._replied) await this._startV2();
    else await writeTo(z.rx, hub.deviceInfo);
    this._stopTimers();
    // Click v2 pods go to sleep after about a minute without a press unless the handshake is repeated every few
    // seconds (the fix used by qdomyos-zwift). Harmless for other controllers.
    this._timers.push(setInterval(() => this._z && this.connected && writeTo(this._z.rx, this._v2 ? [...RIDE_ON, 0x02, 0x03] : RIDE_ON).catch(() => {}), 3000));
    this._timers.push(setInterval(() => this._z && this.connected && writeTo(this._z.rx, hub.deviceInfo).catch(() => {}), 30000));
  }

  async _startV2() {
    this._v2 = true;
    for (const bytes of [[...RIDE_ON, 0x02, 0x03], [0x00, 0x08, 0x00], [0x00, 0x08, 0x10]]) {
      await writeTo(this._z.rx, bytes);
      await sleep(100);
    }
  }

  _stopTimers() { this._timers.forEach(clearInterval); this._timers = []; }

  _reply(bytes, dv) {
    this.debug.reply = hex(dv);
    // Device information (opcode 0x3c) names the device type: 10 is a Click v2 right pod, 11 the left pod.
    if (bytes[0] === 0x3c) {
      try {
        const type = decode(decode(decode(bytes, 1)[2][0])[1][0])[10]?.[0];
        const side = type === 10 ? 'right' : type === 11 ? 'left' : null;
        if (side && side !== this.side) { this.side = side; this.kind = `Click v2 ${side} pod`; this.onchange(); }
      } catch { /* other layouts: ignore */ }
    }
    if (isRideOn(bytes)) {
      this._replied = true;
      if (bytes.length > 8) { // an old Click asking for the encrypted handshake, which is not supported
        this.status = 'This Click wants an encrypted connection. Update its firmware in the Zwift Companion app, then pair again.';
        this.onchange();
      }
    }
  }

  _frame(bytes, dv) {
    const op = bytes[0];
    if (op === 0x19 || op === 0x15) return; // idle heartbeat
    this.debug.frame = hex(dv);
    this.onraw(this.debug.frame);
    if (isRideOn(bytes)) { this._replied = true; return; }
    if (op === 0xff && bytes[1] === 0x03) { // a locked Click v2 pod
      writeTo(this._z.rx, [0xff, 0x04, 0x00]).catch(() => {});
      this.status = `Locked${this.side ? ` (${this.side} pod)` : ''}. Riding Zwift with it once unlocks it for about 24 hours. Pair the other pod in the other Shifter slot.`;
      this.onchange();
      return;
    }
    let up = false, down = false;
    if (op === 0x37) { // original Click: field 1 is +, field 2 is −; 0 (or missing) means pressed
      const f = decode(bytes, 1);
      up = (f[1]?.[0] ?? 0) === 0;
      down = (f[2]?.[0] ?? 0) === 0;
      this.kind = 'Zwift Click';
    } else if (op === 0x23) { // Click v2 and Zwift Ride: a bitmap of all buttons
      const f = decode(bytes, 1);
      if (f[1] === undefined) return;
      const pressed = ~f[1][0];
      up = (pressed & UP_BITS) !== 0;
      down = (pressed & DOWN_BITS) !== 0;
      this.kind = this.kind || 'Zwift Click v2';
      this._v2 = true;
    } else if (op === 0x07) { // Zwift Play: button layout not mapped yet
      this.kind = 'Zwift Play';
      return;
    } else {
      this.debug.unknown = (this.debug.unknown || 0) + 1;
      return;
    }
    // Act on the moment a button goes down, once per press.
    if (up && !this._held.up) this._press(1);
    if (down && !this._held.down) this._press(-1);
    this._held = { up, down };
  }

  _press(direction) {
    this.presses++;
    this.lastPress = direction > 0 ? '+' : '−';
    if (this.status.startsWith('Connected')) this.status = '';
    this.onshift(direction);
    this.onchange();
  }
}
