// Smart trainer connection, for trainers such as the Van Rysel D100.
// Two ways of controlling resistance:
//  - Zwift mode: on "Zwift Ready" trainers (sold with the Zwift Cog) the app sends the virtual gear ratio and the
//    grade, and the trainer works out the resistance itself, the way Zwift does it.
//  - FTMS mode: on any other smart trainer the app works the gear into the simulated grade it sends.
// Power is read from the Zwift data, the FTMS data or the Cycling Power service, whichever the trainer provides.
import { hex, bytesOf } from './protobuf.js';
import { recall, remember, reconnect, connectOnce, sleep, keepConnected, listen } from './sensors.js';
import { ZWIFT_SERVICE, ZWIFT_SERVICE_SHORT, openZwift, writeTo, hub, ridingData, isRideOn } from './zwift.js';

const FTMS = 0x1826, INDOOR_BIKE_DATA = 0x2ad2, CONTROL_POINT = 0x2ad9;
const POWER_SERVICE = 0x1818, POWER_MEASUREMENT = 0x2a63;
const REMEMBER = 'device-trainer'; // a new key: the trainer must be picked once more so Chrome allows Zwift mode
const SERVICES = [FTMS, POWER_SERVICE, ZWIFT_SERVICE, ZWIFT_SERVICE_SHORT];

export class Trainer {
  constructor() {
    this.connected = false;
    this.name = '';
    this.mode = ''; // 'zwift' or 'ftms'
    this.cadence = null; // reported by the trainer, if it does
    this.heartRate = 0; // some trainers pass on a paired heart rate strap
    this.wheelKmh = 0; // speed of the trainer's own flywheel, as it reports it
    this.onchange = () => {};
    this.packets = 0; // data messages received, to show the link is alive
    this.lastAt = 0; // when the last one arrived (performance.now())
    this.problem = ''; // last thing the trainer refused, if any
    this.debug = {}; // raw view of the link, for troubleshooting
    this.weights = { rider: 75, bike: 11 };
    this._src = { zwift: null, ftms: null, cps: null }; // { watts, at } per power source
    this._crank = null;
    this._queue = Promise.resolve();
    this._last = { key: '', at: 0 };
    this._wanted = false; // true once the user has connected, so a dropped link is restored
  }

  get native() { return this.mode === 'zwift'; }

  static get supported() { return typeof navigator !== 'undefined' && !!navigator.bluetooth; }
  static get remembered() { return recall(REMEMBER); }

  // Latest power in watts from the freshest source, preferring the trainer's own Zwift data.
  get power() {
    const now = performance.now();
    for (const k of ['zwift', 'ftms', 'cps']) if (this._src[k] && now - this._src[k].at < 3000) return this._src[k].watts;
    return 0;
  }

  // Connect through Chrome's device picker. If a trainer is remembered, the picker lists only that one.
  async connect() {
    const known = recall(REMEMBER);
    const options = (filters) => ({ filters, optionalServices: SERVICES });
    let device;
    try {
      device = await navigator.bluetooth.requestDevice(options(known?.name ? [{ name: known.name }]
        : [{ services: [FTMS] }, { services: [ZWIFT_SERVICE_SHORT] }, { namePrefix: 'VANRYSEL' }, { namePrefix: 'D100' }, { namePrefix: 'Van Rysel' }, { namePrefix: 'Zwift Hub' }]));
    } catch (err) {
      if (!known || err.name !== 'NotFoundError') throw err;
      device = await navigator.bluetooth.requestDevice(options([{ services: [FTMS] }]));
    }
    // Through the same one-at-a-time gate as the automatic attempts, so the two never talk over each other.
    device._reason = '';
    if (!await connectOnce(device, (d) => this._open(d), () => this.connected)) throw new Error(device._reason || 'the trainer did not answer');
  }

  // Reconnect to the remembered trainer without the picker, where Chrome allows it.
  async resume() {
    return this.connected || reconnect(REMEMBER, (d) => this._open(d), () => this.connected);
  }

  async _open(device) {
    keepConnected(device, (d) => this._open(d), () => this.connected, () => this._wanted, () => {
      this.connected = false;
      this._src = { zwift: null, ftms: null, cps: null };
      this.wheelKmh = 0;
      this.onchange();
    });
    const step = (name) => { // where a connection has got to, for the diagnostics log
      device._step = name;
      fetch('/log', { method: 'POST', body: JSON.stringify({ at: new Date().toISOString(), type: 'connect step', device: device.name, step: name }) }).catch(() => {});
    };
    step('opening Bluetooth link');
    const server = await device.gatt.connect();
    this.debug = { services: [] };
    step('reading fitness machine service');
    // FTMS: always used for the flywheel speed, and for control when Zwift mode is not available.
    const ftms = await server.getPrimaryService(FTMS);
    this.debug.services.push('ftms');
    const data = await ftms.getCharacteristic(INDOOR_BIKE_DATA);
    listen(data, (e) => this._bikeData(e.target.value));
    step('subscribing to bike data');
    await data.startNotifications();
    step('setting up control');
    this._cp = await ftms.getCharacteristic(CONTROL_POINT);
    listen(this._cp, (e) => {
      const v = e.target.value; // replies are [0x80, command, result]; result 1 means accepted
      this.debug.reply = hex(v);
      if (v.byteLength >= 3 && v.getUint8(0) === 0x80 && v.getUint8(2) !== 1) {
        this.problem = `command 0x${v.getUint8(1).toString(16)} refused (code ${v.getUint8(2)})`;
      }
    });
    await this._cp.startNotifications();
    step('checking power service');
    try { // optional second source of power and cadence
      const power = await (await server.getPrimaryService(POWER_SERVICE)).getCharacteristic(POWER_MEASUREMENT);
      listen(power, (e) => this._powerData(e.target.value));
      await power.startNotifications();
      this.debug.services.push('cycling power');
    } catch { /* not every trainer has it */ }

    this.name = device.name || 'Trainer';
    remember(REMEMBER, device);
    this.connected = this._wanted = true;
    this.packets = 0;
    this.problem = '';
    this._last = { key: '', at: 0 };
    step('starting Zwift mode');
    this.mode = (await this._startZwiftMode(server)) ? 'zwift' : 'ftms';
    step(`connected in ${this.mode} mode`);
    this.debug.mode = this.mode;
    if (!this.native) {
      this._write([0x00]); // FTMS: request control
      this._write([0x07]); // FTMS: start / resume
    }
    this.onchange();
  }

  // Tries Zwift mode: open the Zwift service, say RideOn and wait for the trainer to answer.
  async _startZwiftMode(server) {
    const z = await openZwift(server);
    if (!z) { this.debug.zwift = 'no Zwift service'; return false; }
    this.debug.services.push(`zwift (${z.uuid})`);
    let answered = false;
    const onZwift = (e) => {
      const bytes = bytesOf(e.target.value);
      if (isRideOn(bytes)) { answered = true; this.debug.zwift = `answered: ${hex(e.target.value)}`; return; }
      const d = ridingData(bytes);
      if (!d) { this.debug.zwiftOther = hex(e.target.value); return; }
      this.packets++;
      this.lastAt = performance.now();
      this.debug.zwiftData = hex(e.target.value);
      this._src.zwift = { watts: d.power, at: this.lastAt };
      // The D100 reports cadence as 0 (it has no sensor) and repeats the power in field 4, so neither is trusted:
      // cadence only counts once it has ever been non-zero, and heart rate comes from a paired strap instead.
      if (d.cadence > 0) this._realCadence = true;
      if (this._realCadence) this.cadence = d.cadence;
    };
    try {
      listen(z.async, onZwift);
      listen(z.tx, onZwift);
      await z.async.startNotifications();
      await z.tx.startNotifications();
      for (let attempt = 0; attempt < 3 && !answered; attempt++) {
        await writeTo(z.rx, hub.rideOn);
        for (let t = 0; t < 20 && !answered; t++) await sleep(100);
      }
    } catch (err) { this.debug.zwift = `error: ${err.message}`; return false; }
    if (!answered) { this.debug.zwift = this.debug.zwift || 'no answer to RideOn'; return false; }
    this._z = z;
    // The start-up sequence Zwift itself sends, then the current gear with the weights.
    for (const bytes of [hub.init, hub.gear(this._ratio || 2.4, this.weights.bike, this.weights.rider), hub.deviceInfo, hub.simulation(0)]) {
      await writeTo(z.rx, bytes).catch((err) => { this.debug.writeError = err.message; });
      await sleep(150);
    }
    return true;
  }

  // FTMS Indoor Bike Data: a flags word followed by the optional fields it announces, in order.
  _bikeData(dv) {
    this.lastAt = performance.now(); // proof the link is alive in either mode: Zwift data can go quiet while this flows
    if (!this.native) this.packets++;
    this.debug.bike = hex(dv);
    const flags = dv.getUint16(0, true);
    let o = 2;
    if (!(flags & 0x0001)) { this.wheelKmh = dv.getUint16(o, true) / 100; o += 2; } // instantaneous speed
    if (flags & 0x0002) o += 2; // average speed
    if (flags & 0x0004) { if (!this.native) this.cadence = dv.getUint16(o, true) / 2; o += 2; }
    if (flags & 0x0008) o += 2; // average cadence
    if (flags & 0x0010) o += 3; // total distance
    if (flags & 0x0020) o += 2; // resistance level
    if (flags & 0x0040 && o + 2 <= dv.byteLength) { this._src.ftms = { watts: Math.max(0, dv.getInt16(o, true)), at: performance.now() }; o += 2; }
  }

  // Cycling Power Measurement: flags, instantaneous power, then optional fields; crank data gives cadence.
  _powerData(dv) {
    this.debug.powerRaw = hex(dv);
    const flags = dv.getUint16(0, true);
    this._src.cps = { watts: Math.max(0, dv.getInt16(2, true)), at: performance.now() };
    let o = 4;
    if (flags & 0x01) o += 1; // pedal power balance
    if (flags & 0x04) o += 2; // accumulated torque
    if (flags & 0x10) o += 6; // wheel revolution data
    if (flags & 0x20 && o + 4 <= dv.byteLength && !this.native) {
      const revs = dv.getUint16(o, true), time = dv.getUint16(o + 2, true); // time in 1/1024 s
      if (this._crank && time !== this._crank.time) {
        const rpm = (((revs - this._crank.revs) & 0xffff) / (((time - this._crank.time) & 0xffff) / 1024)) * 60;
        if (rpm >= 0 && rpm < 220) this.cadence = rpm;
      }
      this._crank = { revs, time };
    }
  }

  _write(bytes) {
    this._queue = this._queue
      .then(() => this._cp.writeValueWithResponse(new Uint8Array(bytes)))
      .catch((err) => { this.debug.writeError = err.message; });
    return this._queue;
  }
  _writeZwift(bytes) {
    this._queue = this._queue.then(() => writeTo(this._z.rx, bytes)).catch((err) => { this.debug.writeError = err.message; });
    return this._queue;
  }

  // Sends a command unless the same one went out in the last few seconds (Zwift mode needs a regular reminder).
  _send(key, bytes) {
    const now = performance.now();
    if (!this.connected || (key === this._last.key && now - this._last.at < 4000)) return;
    this._last = { key, at: now };
    this.debug.sent = key;
    if (this.native) this._writeZwift(bytes); else this._write(bytes);
  }

  setWeights(riderKg, bikeKg) {
    this.weights = { rider: riderKg, bike: bikeKg };
    if (this.native) this._writeZwift(hub.gear(this._ratio || 2.4, bikeKg, riderKg));
  }

  // Virtual gear ratio. In Zwift mode it goes straight to the trainer; in FTMS mode the caller folds it into the grade.
  setGear(ratio) {
    if (ratio === this._ratio) return;
    this._ratio = ratio;
    if (this.native && this.connected) { this.debug.gear = ratio; this._writeZwift(hub.gear(ratio)); }
  }

  // Simulation: the trainer resists as if climbing `gradePct`. In FTMS mode rolling and air resistance are sent
  // as zero because the app folds them, and the gear, into the grade.
  setSimulation(gradePct) {
    const g = Math.round(Math.max(-20, Math.min(30, gradePct)) * 100);
    if (this.native) this._send('sim' + g, hub.simulation(g / 100));
    else this._send('sim' + g, [0x11, 0, 0, g & 0xff, (g >> 8) & 0xff, 0, 0]);
  }

  // ERG: the trainer holds `watts` whatever the cadence.
  setTargetPower(watts) {
    const w = Math.round(Math.max(0, watts));
    this._send('erg' + w, this.native ? hub.targetPower(w) : [0x05, w & 0xff, (w >> 8) & 0xff]);
  }
}
