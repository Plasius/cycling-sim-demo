// The ride: a route followed through Google Street View photos, with the trainer, the Zwift Click and workouts.
import { Trainer } from './ftms.js';
import { ZwiftController } from './zwift.js';
import { bluetoothSupported, bluetoothCapabilities } from './sensors.js';
import { GEARS, REF_GEAR, BIKE_KG, stepSpeed, trainerGrade, setCdA, pedalRpm } from './physics.js';
import { WORKOUT_GROUPS, ZONES, zoneOf, buildWorkout, stepAt, stepWatts, kcalFromKj } from './workouts.js';
import { createRoute } from './route.js';
import { createPlanner } from './planner.js';

const $ = (id) => document.getElementById(id);
const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ } },
};

// A Click v2 is two pods that pair as two separate devices, so there are two controller slots.
const trainer = new Trainer();
const pods = [new ZwiftController('device-controller'), new ZwiftController('device-controller-2')];
const state = {
  route: null, speed: 0, power: 0, gear: REF_GEAR, kj: 0, time: 0, climbed: 0, lastAlt: null,
  travel: 1, workout: null, workoutTime: 0, sendTimer: 0, shiftTimer: 0, autoGear: true,
  test: null, // ramp test progress: { best, minute: [watts per second], low }
  paused: true, // rides begin paused; Start, or pedalling, gets them going
  pedalling: 0, // seconds of steady pedalling while paused
};
window.sim = state; // handy when testing from the console

// ---------- rider ----------
for (const id of ['height', 'weight', 'ftp', 'intake', 'burn', 'ring']) {
  $(id).value = store.get(id, Number($(id).value));
  $(id).addEventListener('change', () => { store.set(id, Number($(id).value)); riderChanged(); });
}
const riderKg = () => Math.max(40, Number($('weight').value) || 90);
const ftp = () => Math.max(80, Number($('ftp').value) || 200);
const COG_TEETH = 14; // the Zwift Cog
const physicalRatio = () => Math.max(20, Number($('ring').value) || 34) / COG_TEETH;
// Air drag from body size: frontal area from height and weight (Bassett et al.), times a riding-on-the-hoods drag coefficient.
function riderChanged() {
  const h = (Number($('height').value) || 182) / 100, m = riderKg();
  setCdA(0.88 * (0.0293 * h ** 0.725 * m ** 0.425 + 0.0604));
  if (trainer.connected) trainer.setWeights(m, BIKE_KG);
  if ($('planner-workouts')) renderWorkoutChoices();
  $('ftp-note').textContent = `${(ftp() / m).toFixed(1)} W/kg. Not sure of your FTP? Ride the Ramp FTP Test (in Workouts) and it is set for you.`;
  describePlan();
}

// ---------- gears ----------
const gearBar = $('gear-bar');
for (let i = 0; i < GEARS.length; i++) gearBar.append(document.createElement('i'));
function showGear(flash) {
  $('h-gear').textContent = state.gear + 1;
  [...gearBar.children].forEach((el, i) => el.classList.toggle('on', i <= state.gear));
  $('h-gearmode').textContent = `${GEARS[state.gear].toFixed(2)} · ${state.autoGear ? 'AUTO' : 'MANUAL'}`;
  if (flash) { const box = $('gear-box'); box.classList.remove('flash'); void box.offsetWidth; box.classList.add('flash'); }
}
const shift = (d) => {
  const next = Math.max(0, Math.min(GEARS.length - 1, state.gear + d));
  if (next === state.gear) return;
  state.gear = next;
  trainer.setGear(GEARS[state.gear]); // Zwift mode: straight to the trainer; FTMS mode: folded into the next grade
  state.sendTimer = 1;
  showGear(true);
};
// Shifting by hand switches automatic shifting off; the Auto button switches it back on.
const setAuto = (on) => { state.autoGear = on; $('gear-auto').classList.toggle('on', on); store.set('autoGear', on); showGear(false); };
// During a workout the trainer holds the target watts, so gears would do nothing. Shifting by hand hands resistance
// back to the gears for the rest of that workout (targets and timing carry on). Not in the ramp test, which needs it.
const manualShift = (d) => {
  if (state.autoGear) setAuto(false);
  if (state.workout && !state.workout.test && !state.freeGears) {
    state.freeGears = true;
    trainer._ratio = null; // send the gear again as the trainer leaves target-power mode
    trainer.setGear(GEARS[state.gear]);
    state.sendTimer = 1;
  }
  shift(d);
};
$('gear-up').addEventListener('click', () => manualShift(1));
$('gear-down').addEventListener('click', () => manualShift(-1));
$('gear-auto').addEventListener('click', () => setAuto(!state.autoGear));
setAuto(store.get('autoGear', true));
let lastPodShift = 0;
pods.forEach((pod, i) => {
  // Click v2 pods pass each other's presses on, so one press can arrive from both within a few milliseconds.
  pod.onshift = (d) => {
    const now = performance.now();
    if (now - lastPodShift < 150) return;
    lastPodShift = now;
    manualShift(d);
    logEvent('shift', { direction: d, pod: i + 1, side: pod.side, frame: pod.debug.frame });
  };
  let sent = 0; // log what the pods send (at most 120 messages a session), to work out unfamiliar button messages
  pod.onraw = (frame) => { if (sent++ < 120) logEvent('pod frame', { pod: i + 1, side: pod.side, frame }); };
});

// Pedalling speed, used only behind the scenes by Auto gears: what the trainer reports, else worked out from its
// flywheel speed (the D100 has no cadence sensor) with the chainring, the 14-tooth Cog and a 2.1 m wheel.
function cadence() {
  if (trainer.cadence !== null && trainer.connected) return trainer.cadence;
  return trainer.wheelKmh > 0.5 ? (trainer.wheelKmh / 3.6 / 2.1 / physicalRatio()) * 60 : null;
}

// ---------- ride controls ----------
$('sim').addEventListener('input', () => { $('sim-val').textContent = `${$('sim').value} W`; });
$('scrub').addEventListener('input', () => {
  if (state.route) { state.route.jump($('scrub').value * state.route.length); state.speed = 0; state.lastAlt = null; sv.last = 0; }
});
for (const b of document.querySelectorAll('[data-travel]')) {
  b.addEventListener('click', () => {
    state.travel = Number(b.dataset.travel);
    document.querySelectorAll('[data-travel]').forEach((o) => o.classList.toggle('on', o === b));
  });
}
// With the switch on (the default) a ride only runs on real power from a trainer; the simulated power slider is
// for trying the app out with the switch off. Demo links are the one exception.
const needTrainer = () => $('need-trainer').checked && !state.demo;
$('need-trainer').checked = store.get('need-trainer', true);
$('sim').disabled = $('need-trainer').checked;
$('need-trainer').addEventListener('change', () => {
  store.set('need-trainer', $('need-trainer').checked);
  $('sim').disabled = $('need-trainer').checked;
  if (needTrainer() && !trainer.connected && state.route && !state.paused) setPaused(true, 'Trainer required');
});

// The summary shown at the end of a route. It stays up until the rider chooses what next.
function finishRide() {
  const km = state.route.odometer / 1000;
  const rows = [['Distance', `${km.toFixed(2)} km`], ['Time', fmt(state.time)],
    ['Average speed', `${(state.time > 1 ? (km * 3600) / state.time : 0).toFixed(1)} km/h`],
    ['Average power', `${state.time > 1 ? Math.round((state.kj * 1000) / state.time) : 0} W`],
    ['Climbed', `${Math.round(state.climbed)} m`], ['Energy', `${Math.round(kcalFromKj(state.kj))} kcal`]];
  state.finished = true;
  state.routeDone = false;
  setPaused(true, 'Route finished');
  $('start-workout').textContent = $('where').textContent;
  $('start-stats').replaceChildren(...rows.flatMap(([k, v]) => ['dt', 'dd'].map((tag) => {
    const el = document.createElement(tag); el.textContent = tag === 'dt' ? k : v; return el;
  })));
  $('start-card').classList.add('finished');
  $('start-note').textContent = '';
  $('start-go').textContent = '▶ Ride it again';
  $('start-go').disabled = false;
  logEvent('finished', Object.fromEntries(rows));
}
function clearFinish() {
  state.finished = state.routeDone = false;
  $('start-card').classList.remove('finished');
}
$('start-new').addEventListener('click', () => planner.open(true));

// Start and pause. While paused the clock stops and the trainer goes light.
function setPaused(paused, title) {
  if (!paused && needTrainer() && !trainer.connected) return;
  if (!paused && state.finished) { // going again from the summary: a fresh ride from the start
    clearFinish();
    state.route.jump(0);
    Object.assign(state, { kj: 0, time: 0, climbed: 0, lastAlt: null });
    state.route.odometer = 0;
  }
  state.paused = paused;
  $('start').classList.toggle('show', paused);
  $('pause-btn').textContent = paused ? '▶ Resume' : '⏸ Pause';
  $('start-go').textContent = paused && state.time > 0 ? '▶ Resume' : '▶ Start';
  if (title) $('start-title').textContent = title;
  if (paused) { state.speed = 0; state.pedalling = 0; if (trainer.connected) trainer.setSimulation(0); }
  if (!paused && state.pendingWorkout) { // the workout picked on the route screen begins with the ride
    $('plan').value = state.pendingWorkout;
    state.pendingWorkout = null;
    setWorkout(true);
  }
}
$('start-go').addEventListener('click', () => setPaused(false));
$('pause-btn').addEventListener('click', () => setPaused(!state.paused, 'Paused'));
const menu = (open) => $('side').classList.toggle('open', open ?? !$('side').classList.contains('open'));
$('menu-btn').addEventListener('click', () => menu());
$('menu-close').addEventListener('click', () => menu(false));
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' && (e.target.type === 'number' || e.target.type === 'password')) return;
  const bump = (d) => { $('sim').value = Number($('sim').value) + d; $('sim').dispatchEvent(new Event('input')); };
  if (e.key === 'ArrowUp' || e.key === '+' || e.key === '=') { manualShift(1); e.preventDefault(); }
  else if (e.key === 'ArrowDown' || e.key === '-') { manualShift(-1); e.preventDefault(); }
  else if (e.key === 'w') bump(10);
  else if (e.key === 's') bump(-10);
  else if (e.key === 'b') { $('metro').checked = !$('metro').checked; $('metro').dispatchEvent(new Event('change')); }
  else if (e.key === 'm') menu();
  else if (e.key === 'Escape') menu(false);
  else if (e.key === ' ' && state.route) { setPaused(!state.paused, 'Paused'); e.preventDefault(); }
});

// ---------- devices ----------
// One tile per kind of device, shown on the route screen and in the menu, as on a pairing screen.
const DEVICES = {
  trainer: { dev: trainer, role: 'Trainer', hint: 'Power and resistance',
    value: () => `${Math.round(trainer.power)} W · ${trainer.native ? 'Zwift mode' : 'FTMS mode'}` },
  // One shifter is usually enough: the left pod of a Click v2 passes on the right pod's presses. Only if the right
  // pod was picked does a second tile appear, to add the left one.
  pod1: { dev: pods[0], role: 'Shifter', hint: 'Zwift Click, Play or Ride. Either Click pod will do.', value: () => podText(pods[0]) },
  pod2: { dev: pods[1], role: 'Shifter: other pod', hint: 'Pair the other Zwift Click here to get the − button',
    value: () => podText(pods[1]), show: () => pods[1].connected || (pods[0].connected && pods[0].side === 'right') },
};
const pairErrors = {};
function podText(pod) {
  if (pod.status) return pod.status;
  const count = ` · ${pod.presses} presses${pod.lastPress ? `, last ${pod.lastPress}` : ''}`;
  if (pod.side === 'left') return `Left pod (−). Your + presses come through it too${count}`;
  if (pod.side === 'right') return `Right pod (+)${count}`;
  return `${pod.kind || 'Ready'}${count}`;
}
function renderDevices() {
  for (const box of [$('devices-planner'), $('devices-menu')]) {
    box.replaceChildren(...Object.entries(DEVICES).filter(([, d]) => !d.show || d.show()).map(([key, d]) => {
      const tile = document.createElement('div');
      tile.className = 'tile' + (d.dev.connected ? ' ok' : '');
      const line = (cls, text) => { const el = document.createElement('div'); el.className = cls; el.textContent = text; return el; };
      const button = document.createElement('button');
      button.textContent = d.dev.connected ? 'Change' : 'Pair';
      button.disabled = !bluetoothSupported();
      button.addEventListener('click', () => pair(key));
      tile.append(line('t-role', d.role), line('t-name', d.dev.connected ? d.dev.name : 'Not paired'),
        line('t-val', pairErrors[key] || (d.dev.connected ? d.value() : d.hint)), button);
      return tile;
    }));
  }
}
function pair(key) {
  pairErrors[key] = '';
  DEVICES[key].dev.connect()
    .then(() => logEvent('paired', { device: key }))
    .catch((err) => { if (err.name !== 'NotFoundError') pairErrors[key] = `Could not connect: ${err.message}`; logEvent('pair failed', { device: key, error: `${err.name}: ${err.message}` }); })
    .finally(renderDevices);
}
for (const [key, d] of Object.entries(DEVICES)) {
  d.dev.onchange = () => {
    renderDevices();
    if (key === 'trainer' && trainer.connected) { trainer.setWeights(riderKg(), BIKE_KG); trainer.setGear(GEARS[state.gear]); }
    logEvent('device', { device: key, connected: d.dev.connected });
  };
}
if (!bluetoothSupported()) $('trainer-note').textContent = 'This browser has no Bluetooth. Test rides work here; open in Chrome to pair devices.';
renderDevices();
setInterval(renderDevices, 1000);
// Reconnect to the devices used last time, now and every 10 seconds (so a device switched on later still joins).
// The trainer also gets the picker when a ride starts, if Chrome cannot reconnect it silently.
const resuming = new Set();
function autoConnect(allowPicker) {
  if (!bluetoothSupported()) return;
  for (const d of pods) {
    if (d.connected || !d.remembered || resuming.has(d)) continue;
    resuming.add(d);
    d.resume().then(renderDevices).finally(() => resuming.delete(d));
  }
  if (trainer.connected || !Trainer.remembered) return;
  if (allowPicker && resuming.has(trainer)) { trainer.connect().catch(() => {}).finally(renderDevices); return; }
  if (resuming.has(trainer)) return;
  resuming.add(trainer);
  trainer.resume().then((ok) => (ok || trainer.connected || !allowPicker ? null : trainer.connect()))
    .catch((err) => { pairErrors.trainer = `Could not connect: ${err.message}`; })
    .finally(() => { resuming.delete(trainer); renderDevices(); });
}
autoConnect(false);
setInterval(() => autoConnect(false), 10000);
bluetoothCapabilities().then((caps) => logEvent('bluetooth', caps));

// Checks the trainer link all the time, riding or not: a red bar shows whenever there is no trainer (or it has gone
// quiet), and a ride pauses if the connection drops. Reconnecting is automatic where Chrome allows it; the button
// covers the cases where Chrome insists on a click.
$('trainer-alert-btn').addEventListener('click', () => pair('trainer'));
function watchTrainer() {
  const on = trainer.connected;
  const quiet = on && trainer.packets > 0 && performance.now() - trainer.lastAt > 5000;
  if (!on && state.route && !state.paused && needTrainer()) setPaused(true, 'Trainer disconnected');
  $('trainer-alert').hidden = !bluetoothSupported() || state.demo || (on ? !quiet : !needTrainer());
  $('trainer-alert-btn').hidden = on;
  $('trainer-alert-text').textContent = pairErrors.trainer
    || (quiet ? 'Trainer connected but sending no data. Check that it has power.' : 'No trainer yet. Pedal to wake it.');
}
setInterval(watchTrainer, 1000);

// Diagnostics for troubleshooting, written to trainer-log.jsonl by the local server.
function logEvent(type, extra = {}) {
  fetch('/log', { method: 'POST', body: JSON.stringify({
    at: new Date().toISOString(), type, ...extra,
    trainer: trainer.connected ? { name: trainer.name, mode: trainer.mode, watts: trainer.power, cadence: trainer.cadence, wheelKmh: trainer.wheelKmh, packets: trainer.packets, problem: trainer.problem, raw: trainer.debug } : null,
    pods: pods.map((pod) => (pod.connected ? { name: pod.name, kind: pod.kind, presses: pod.presses, status: pod.status, raw: pod.debug } : null)),
  }) }).catch(() => {});
}

// ---------- workouts ----------
for (const g of WORKOUT_GROUPS) {
  const group = document.createElement('optgroup');
  group.label = g.label;
  for (const it of g.items) group.append(new Option(it.name, it.id));
  $('plan').append(group);
}
$('plan').value = store.get('plan', 'endurance');
const fmt = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
};
function describePlan() {
  const id = $('plan').value;
  const w = buildWorkout(id, ftp(), Number($('burn').value) || 300);
  document.querySelector('.kcal-only').style.display = id.startsWith('kcal') ? '' : 'none';
  $('plan-about').textContent = w.about;
  const kg = riderKg(), intake = Number($('intake').value) || 1200;
  // Rough maintenance for a mostly sedentary adult; a placeholder until age and sex are asked for.
  const maintenance = Math.round(kg * 26);
  const deficit = Math.round(maintenance + w.kcal - intake);
  $('plan-note').textContent = (w.test ? 'Lasts until you cannot hold the target. ' : `${fmt(w.seconds)} burning about ${Math.round(w.kcal)} kcal at FTP ${ftp()} W. `) +
    `Rough maintenance ${maintenance} kcal + ride − intake ${intake} = ${deficit} kcal daily deficit. ` +
    `Protein: at least ${Math.round(kg * 0.8)} g a day; ${Math.round(kg * 1.2)} to ${Math.round(kg * 1.6)} g helps keep muscle while in a deficit.`;
  $('plan-warn').textContent = deficit > 1000
    ? 'This deficit is larger than the roughly 1000 kcal a day usually advised without medical supervision. Keep rides short and easy, or eat more on ride days.'
    : '';
  return w;
}
$('plan').addEventListener('change', () => { store.set('plan', $('plan').value); describePlan(); });

// Step 1 on the route screen: pick a workout (or none), then a route. The workout starts when the ride does.
let nextWorkout = store.get('nextWorkout', 'none');
function renderWorkoutChoices() {
  const box = $('planner-workouts');
  const items = [{ id: 'none', name: 'Just ride', detail: 'No workout: ride at your own pace, shifting as you like.' },
    ...WORKOUT_GROUPS.slice(0, 2).flatMap((g) => g.items.map((it) => ({ id: it.id })))];
  box.replaceChildren(...items.map((it) => {
    const b = document.createElement('button'), title = document.createElement('b'), info = document.createElement('span');
    if (it.id === 'none') { title.textContent = it.name; info.textContent = it.detail; } else {
      const w = buildWorkout(it.id, ftp(), 300);
      title.textContent = w.name;
      // Coloured squares for the zones it visits, then the length.
      const zones = [...new Set(w.steps.map((st) => zoneOf(stepWatts(st, ftp(), st.seconds / 2) / ftp()).n))].sort();
      for (const n of zones) { const sq = document.createElement('i'); sq.style.background = ZONES[n - 1].colour; info.append(sq); }
      info.append(` ${w.test ? 'until you stop, about 20 min' : `${Math.round(w.seconds / 60)} min`} · ${zones.length > 1 ? `zones ${zones[0]}–${zones[zones.length - 1]}` : `zone ${zones[0]}`}`);
    }
    b.append(title, info);
    b.classList.toggle('on', it.id === nextWorkout);
    b.addEventListener('click', () => { nextWorkout = it.id; store.set('nextWorkout', it.id); renderWorkoutChoices(); });
    return b;
  }));
  $('planner-workout-about').textContent = nextWorkout === 'none' ? '' : buildWorkout(nextWorkout, ftp(), 300).about;
}
renderWorkoutChoices();
let lastBeep = -1, lastStep = -1, lastSaid = '', lastWatts = 0; // countdown and coaching progress
function setWorkout(on) {
  state.workout = on ? describePlan() : null;
  state.workoutTime = 0;
  state.freeGears = false;
  if (on && state.paused && state.route) setPaused(false);
  state.test = on && state.workout.test ? { best: 0, minute: [], low: 0 } : null;
  $('workout').textContent = state.workout ? 'Stop workout' : 'Start workout';
  $('target').style.display = state.workout ? 'block' : 'none';
  chartImage = null; // drawn on the first frame, once the panel is visible and has a size
  lastStep = lastBeep = -1;
  lastSaid = '';
  if (!on && window.speechSynthesis) speechSynthesis.cancel();
  if (on) { state.kj = 0; state.time = 0; state.climbed = 0; menu(false); }
}
$('workout').addEventListener('click', () => {
  if (state.workout?.test) finishRampTest();
  setWorkout(!state.workout);
});
for (const id of ['sound', 'voice']) {
  $(id).checked = store.get(id, true);
  $(id).addEventListener('change', () => { store.set(id, $(id).checked); if (!$(id).checked && id === 'voice') speechSynthesis?.cancel(); });
}
riderChanged();

// Sounds. Chrome only allows a page to make sound after a click or key press, so the audio is switched on then.
let audio = null;
function unlockAudio() {
  try { audio ||= new AudioContext(); if (audio.state === 'suspended') audio.resume(); } catch { /* no audio */ }
}
addEventListener('pointerdown', unlockAudio);
addEventListener('keydown', unlockAudio);
// One tone; `at` delays it in seconds so short tunes can be played.
function beep(freq, ms, volume = 0.22, at = 0) {
  if (!audio || audio.state !== 'running' || !store.get('sound', true)) return;
  const t = audio.currentTime + at, osc = audio.createOscillator(), gain = audio.createGain();
  osc.type = 'triangle';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(volume, t + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
  osc.connect(gain).connect(audio.destination);
  osc.start(t);
  osc.stop(t + ms / 1000 + 0.02);
}
const chime = (up) => (up ? [523, 659, 784] : [784, 659, 523]).forEach((f, i) => beep(f, 220, 0.25, i * 0.11)); // rising before harder steps
// Spoken coaching, using the voice built into the computer.
function say(text) {
  if (!store.get('voice', true) || !window.speechSynthesis) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.05;
  speechSynthesis.speak(u);
}
const spokenTime = (sec) => (sec >= 60 ? `${Math.round(sec / 60)} minute${Math.round(sec / 60) === 1 ? '' : 's'}` : `${Math.round(sec)} seconds`);

// ---------- metronome ----------
// A visual metronome under the map: two pedals going round at the pace to aim for, the bar at the bottom lighting
// up as each one passes. Free riding: the pace that holds the target power on flat road in the current gear (the
// trainer resists according to the gear, so pace sets power). In a workout the trainer holds the watts whatever
// the pace, so it shows a steady rhythm for the step instead.
for (const [id, fallback] of [['metro', false], ['metro-watts', 150]]) {
  const el = $(id);
  if (el.type === 'checkbox') el.checked = store.get(id, fallback); else el.value = store.get(id, fallback);
  el.addEventListener('change', () => store.set(id, el.type === 'checkbox' ? el.checked : Number(el.value)));
}
const metro = { angle: 0, rpm: 0, text: '', tick: 0 };
function metronomeTarget() {
  const at = state.workout ? stepAt(state.workout, state.workoutTime, ftp()) : null;
  if (at) return { rpm: at.step.cad ? (at.step.cad[0] + at.step.cad[1]) / 2 : 90, text: `Steady rhythm for ${at.watts} W` };
  const watts = Math.max(50, Number($('metro-watts').value) || 150), rpm = pedalRpm(watts, riderKg(), GEARS[state.gear]);
  const advice = rpm > 105 ? '. Shift up for a slower pace.' : rpm < 70 ? '. Shift down for a quicker pace.' : '';
  return { rpm, text: `To hold ${watts} W in gear ${state.gear + 1}${advice}` };
}
function updateMetronome(now, dt) {
  const on = $('metro').checked && state.route && !state.paused;
  $('metro-big').classList.toggle('on', !!on);
  if (!on) return;
  if (now - metro.tick > 250) { // the target only changes with gear, power or workout step
    metro.tick = now;
    const t = metronomeTarget();
    metro.rpm = Math.max(40, Math.min(130, t.rpm));
    $('m-rpm').textContent = Math.round(metro.rpm);
    $('m-text').textContent = t.text;
  }
  const before = metro.angle % 180;
  metro.angle = (metro.angle + (metro.rpm / 60) * 360 * dt) % 360;
  $('crank-arm').style.transform = `rotate(${metro.angle}deg)`;
  // A pedal reaches the bottom every half turn (at 180° for the top one, 0° for the other): light the bar briefly.
  const near = Math.min(metro.angle % 180, 180 - (metro.angle % 180));
  $('crank').classList.toggle('hit', near < 14 || metro.angle % 180 < before);
}

// The shape of the whole session as zone-coloured bars, redrawn with a progress line each frame.
const chart = $('t-chart');
let chartImage = null;
function drawWorkoutChart() {
  const w = state.workout, cw = (chart.width = chart.clientWidth * 2), ch = (chart.height = chart.clientHeight * 2);
  if (!cw || !ch) return;
  const g = chart.getContext('2d');
  g.clearRect(0, 0, cw, ch);
  let t = 0, top = 0;
  for (const st of w.steps) top = Math.max(top, stepWatts(st, ftp(), 0), stepWatts(st, ftp(), st.seconds));
  for (const st of w.steps) {
    const x0 = (t / w.seconds) * cw, x1 = ((t + st.seconds) / w.seconds) * cw;
    const h0 = (stepWatts(st, ftp(), 0) / top) * ch, h1 = (stepWatts(st, ftp(), st.seconds) / top) * ch;
    g.fillStyle = zoneOf(stepWatts(st, ftp(), st.seconds / 2) / ftp()).colour;
    g.beginPath(); g.moveTo(x0, ch); g.lineTo(x0, ch - h0); g.lineTo(x1, ch - h1); g.lineTo(x1, ch); g.closePath(); g.fill();
    t += st.seconds;
  }
  chartImage = g.getImageData(0, 0, cw, ch);
}

// Ramp test: FTP is 75% of the best one-minute power; the test ends when the rider falls well below the target.
function finishRampTest() {
  const t = state.test;
  if (!t || t.best < 80) return;
  const value = Math.round(t.best * 0.75);
  $('ftp').value = value;
  store.set('ftp', value);
  riderChanged();
  $('t-text').textContent = `Test finished. Best minute ${Math.round(t.best)} W, so your FTP is about ${value} W. It is now set for every workout.`;
  logEvent('ramp test', { best: Math.round(t.best), ftp: value });
}

// ---------- Street View ----------
// The view is Google Street View at the rider's position, facing along the route: a new photo every few seconds,
// with a slow zoom in between so it feels like moving forward.
const sv = { pano: null, service: null, panoId: '', last: 0, lastS: -1, busy: false, zoom: 0, loading: null, used: null, stopped: '' };
// Google's free allowance is 5,000 Street View panoramas a month. To be safe the app counts every panorama it
// opens and every new photo it moves to (in case Google bills each one), and stops at 4,500, leaving a margin.
// The count is kept by the local server (usage.json), so clearing browser data cannot reset it. If the count
// cannot be read or saved, no photo is loaded.
const SV_MONTHLY_LIMIT = 4500;
async function svUsage(add = 0) {
  try {
    const res = await fetch('/usage', add ? { method: 'POST', body: JSON.stringify({ streetView: add }) } : {});
    if (!res.ok) throw new Error();
    sv.used = (await res.json()).streetView;
  } catch { sv.used = null; }
  $('sv-usage').textContent = sv.used === null ? 'Photo count unavailable, so Street View is paused.'
    : `${sv.used} of ${SV_MONTHLY_LIMIT} Street View photos used this month (Google's free allowance is 5,000).`;
  return sv.used;
}
// Takes one photo from this month's allowance. Returns false, and stops the photos, if it would go over the limit
// or the count cannot be checked.
async function spendPhoto() {
  const before = await svUsage();
  if (before === null || before + 1 > SV_MONTHLY_LIMIT) { stopPhotos(); return false; }
  const after = await svUsage(1);
  if (after === null || after > SV_MONTHLY_LIMIT) { stopPhotos(); return false; }
  return true;
}
// Without photos the ride carries on: the map and the figures keep going over a plain background.
function stopPhotos(message) {
  sv.stopped = message || (sv.used === null
    ? 'Street View is paused because the photo count could not be checked. Your ride carries on; the map shows where you are.'
    : 'This month\'s Street View limit is reached, so photos are paused until the 1st. Your ride carries on; the map shows where you are.');
  $('sv-off').textContent = sv.stopped;
  $('sv-off').style.display = 'grid';
}
svUsage();
if (store.get('sv-every', '10') === '7' && !store.get('sv-every-10', false)) store.set('sv-every', '10'); // new default: 10 s
store.set('sv-every-10', true);
for (const [id, fallback] of [['sv-every', '10'], ['sv-key', '']]) {
  $(id).value = store.get(id, fallback);
  $(id).addEventListener('change', () => { store.set(id, $(id).value); });
}
// The Google Maps key: typed in the menu, or else read from config.local.json next to the app.
const localConfig = fetch('config.local.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
async function googleKey() { return $('sv-key').value.trim() || (await localConfig).googleMapsKey || ''; }
async function loadGoogle() {
  const key = await googleKey();
  if (window.google?.maps?.StreetViewPanorama) return;
  sv.loading ||= new Promise((resolve, reject) => {
    window.__gmapsReady = resolve;
    window.gm_authFailure = () => stopPhotos('Google refused the API key. Check it in Menu → View, and that the Maps JavaScript API is enabled for it.');
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?v=weekly&callback=__gmapsReady${key ? `&key=${encodeURIComponent(key)}` : ''}`;
    script.onerror = () => reject(new Error('Google Maps could not be loaded'));
    document.head.append(script);
  });
  return sv.loading;
}
async function startStreetView() {
  try {
    await loadGoogle();
    if (!sv.pano) {
      if (!(await spendPhoto())) return; // opening a panorama is what Google bills
      sv.service = new google.maps.StreetViewService();
      sv.pano = new google.maps.StreetViewPanorama($('sv-pano'), {
        disableDefaultUI: true, linksControl: false, clickToGo: false, scrollwheel: false, showRoadLabels: false, motionTracking: false,
      });
    }
    sv.last = 0;
  } catch (err) { stopPhotos(`${err.message}. Your ride carries on; the map shows where you are.`); }
}
async function nextPhoto(lat, lng, bearing) {
  sv.busy = true;
  try {
    const { data } = await sv.service.getPanorama({
      location: { lat, lng }, radius: 60, preference: google.maps.StreetViewPreference.NEAREST, source: google.maps.StreetViewSource.OUTDOOR,
    });
    const id = data.location.pano;
    if (id !== sv.panoId) {
      if (sv.panoId && !(await spendPhoto())) return; // counted as if each new photo were billed
      $('sv-fade').style.opacity = 0.55;
      await new Promise((r) => setTimeout(r, 250));
      sv.pano.setPano(id);
      sv.panoId = id;
      sv.zoom = 0;
      setTimeout(() => { $('sv-fade').style.opacity = 0; }, 350);
    }
    sv.pano.setPov({ heading: bearing, pitch: 2 });
    $('sv-note').textContent = `Street View photo from ${data.imageDate || 'an unknown date'}.`;
  } catch {
    $('sv-note').textContent = 'No Street View photos near here; still riding, the photo updates when there are.';
  } finally { sv.busy = false; }
}
function updateStreetView(now, r, dt) {
  if (!sv.pano || sv.stopped) return;
  if (sv.used === null) return; // count unknown: no new photos
  if (sv.used >= SV_MONTHLY_LIMIT) { stopPhotos(); return; }
  // Creep forward between photos in proportion to speed, like walking up the picture.
  sv.zoom = Math.min(1.1, sv.zoom + state.speed * state.travel * dt * 0.012);
  sv.pano.setZoom(sv.zoom);
  const moved = sv.lastS < 0 ? Infinity : Math.abs(r.odometer - sv.lastS);
  if (sv.busy || now - sv.last < Number($('sv-every').value) * 1000 || moved < 8) return;
  sv.last = now;
  sv.lastS = r.odometer;
  const p = r.here();
  nextPhoto(p.lat, p.lng, r.bearing());
}
startStreetView();

// ---------- maps ----------
// The minimap: a real street map, round and turning with the rider, who stays in the middle.
const miniMap = L.map('minimap-map', {
  zoomControl: false, attributionControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false,
  boxZoom: false, keyboard: false, touchZoom: false, zoomSnap: 0, fadeAnimation: false,
}).setView([47.503, 19.04], 16);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(miniMap);
const miniRoute = L.polyline([], { color: '#3d8bff', weight: 6, opacity: 0.9 }).addTo(miniMap);
let miniBearing = 0;
function updateMinimap(r) {
  const p = r.here();
  // Turn smoothly towards the direction of travel, the short way round.
  const target = r.bearing(), diff = ((target - miniBearing + 540) % 360) - 180;
  miniBearing = (miniBearing + diff * 0.25 + 360) % 360;
  miniMap.setView([p.lat, p.lng], 16.5, { animate: false });
  $('minimap-map').style.transform = `rotate(${-miniBearing}deg)`;
  $('minimap-north').style.transform = `rotate(${-miniBearing}deg) translateY(-86px) rotate(${miniBearing}deg)`;
}

// The bottom strip: the whole route's shape and its elevation profile, with the rider's position on both.
const profile = $('profile'), overview = $('map');
let profileImage = null, overviewImage = null, overviewFit = null;
function drawProfile(values, label) {
  const w = (profile.width = profile.clientWidth * 2), h = (profile.height = profile.clientHeight * 2);
  const g = profile.getContext('2d');
  let lo = Infinity, hi = -Infinity;
  for (const e of values) { lo = Math.min(lo, e); hi = Math.max(hi, e); }
  const span = Math.max(20, hi - lo);
  g.beginPath();
  g.moveTo(0, h);
  for (let x = 0; x <= w; x += 2) {
    const i = Math.min(values.length - 1, Math.floor((x / w) * values.length));
    g.lineTo(x, h - 6 - ((values[i] - lo) / span) * (h - 40));
  }
  g.lineTo(w, h);
  g.fillStyle = 'rgba(61,139,255,0.45)';
  g.fill();
  g.fillStyle = '#9aa7b4';
  g.font = '22px -apple-system, sans-serif';
  g.fillText(`${label} · ${Math.round(lo)} m to ${Math.round(hi)} m`, 8, 26);
  profileImage = g.getImageData(0, 0, w, h);
}
function drawOverview(points) {
  const w = (overview.width = overview.clientWidth * 2), h = (overview.height = overview.clientHeight * 2);
  const k0 = Math.cos((points[0][1] * Math.PI) / 180); // shrink longitude to true distance
  const xs = points.map((p) => p[0] * k0), ys = points.map((p) => -p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const k = Math.min((w - 24) / Math.max(1e-9, x1 - x0), (h - 24) / Math.max(1e-9, y1 - y0));
  overviewFit = { k, k0, ox: (w - (x1 - x0) * k) / 2 - x0 * k, oy: (h - (y1 - y0) * k) / 2 - y0 * k };
  const g = overview.getContext('2d');
  g.clearRect(0, 0, w, h);
  g.strokeStyle = '#3d8bff'; g.lineWidth = 4; g.lineJoin = 'round';
  g.beginPath();
  for (let i = 0; i < points.length; i++) g.lineTo(xs[i] * k + overviewFit.ox, ys[i] * k + overviewFit.oy);
  g.stroke();
  overviewImage = g.getImageData(0, 0, w, h);
}

// ---------- starting a ride ----------
// choice: { name, coords } where coords are [longitude, latitude, elevation].
async function loadRide(choice) {
  autoConnect(true); // runs straight from the Ride click, which is what lets Chrome show the picker if needed
  const route = createRoute(choice.coords);
  Object.assign(state, { route, speed: 0, kj: 0, time: 0, climbed: 0, lastAlt: null });
  sv.last = 0; sv.lastS = -1; sv.panoId = '';
  const name = choice.name[0].toUpperCase() + choice.name.slice(1);
  $('where').textContent = name;
  miniRoute.setLatLngs(route.points.map((p) => [p[1], p[0]]));
  drawProfile(route.elevation, `${(route.length / 1000).toFixed(1)} km`);
  drawOverview(route.points);
  menu(false);
  if (state.workout) setWorkout(false);
  state.pendingWorkout = nextWorkout === 'none' ? null : nextWorkout;
  $('start-workout').textContent = state.pendingWorkout ? `Workout: ${buildWorkout(state.pendingWorkout, ftp(), 300).name}` : '';
  clearFinish();
  setPaused(true, name);
  updateMinimap(route);
  miniMap.invalidateSize();
  const p = route.here();
  if (sv.pano && !sv.stopped) nextPhoto(p.lat, p.lng, route.bearing());
}
const planner = await createPlanner(loadRide);
state.load = (choice) => { $('planner').style.display = 'none'; return loadRide(choice); }; // for testing from the console
$('change').addEventListener('click', () => planner.open(true));

// Demo ride: ?demo=<route id>&watts=<power> rides that route at a steady simulated power, with no trainer
// needed (the simulated power is used even if a trainer is connected).
async function startDemo(params) {
  const id = params.get('demo');
  const meta = (await (await fetch('routes/index.json')).json()).find((r) => r.id === id);
  if (!meta) { planner.open(false); return; }
  const data = await (await fetch(`routes/${id}.json`)).json();
  state.demo = true;
  if (params.get('metro')) { $('metro').checked = true; $('metro').dispatchEvent(new Event('change')); } // &metro=1 shows the metronome
  $('sim').value = Number(params.get('watts')) || 180;
  $('sim').dispatchEvent(new Event('input'));
  $('planner').style.display = 'none';
  await loadRide({ name: meta.name, coords: data.coords });
  setPaused(false);
}

// ---------- main loop ----------
function simulate(dt) {
  const r = state.route;
  const at = state.workout ? stepAt(state.workout, state.workoutTime, ftp()) : null;
  if (state.workout && !at) { if (state.workout.test) finishRampTest(); setWorkout(false); }
  // In a demo ride the simulated power is used even if a trainer is connected, so nobody needs to pedal.
  state.power = trainer.connected && !state.demo ? trainer.power : needTrainer() ? 0 : at ? at.watts : Number($('sim').value);
  // Resistance comes from the gears alone: the road is treated as flat for the trainer and for speed. The real
  // gradient is still shown on the dashboard.
  const altitude = r.here().ele;
  if (state.lastAlt !== null && altitude > state.lastAlt && altitude - state.lastAlt < 5) state.climbed += altitude - state.lastAlt;
  state.lastAlt = altitude;
  state.speed = stepSpeed(state.speed, state.power, 0, riderKg(), altitude, dt);
  const reachedEnd = r.advance(state.speed * dt * state.travel);
  // Automatic gears: ease off when the rider is grinding, add resistance when spinning out. Not during workouts,
  // where the trainer holds the target power anyway.
  const rpm = trainer.connected ? cadence() : null;
  state.shiftTimer += dt;
  if (state.autoGear && trainer.connected && !at && rpm !== null && state.power > 15 && state.shiftTimer > 1.2) {
    if (rpm < 72) { shift(-1); state.shiftTimer = 0; }
    else if (rpm > 98) { shift(1); state.shiftTimer = 0; }
  }
  if (state.power > 0 || state.speed > 0.3) { state.time += dt; state.kj += (state.power * dt) / 1000; }
  if (at) {
    state.workoutTime += dt;
    if (state.test && at.step.test) { // ramp test: best rolling minute, and stop once the rider can no longer keep up
      const t = state.test;
      t.minute.push(state.power * dt, dt);
      let e = 0, s = 0;
      for (let i = t.minute.length - 2; i >= 0 && s < 60; i -= 2) { e += t.minute[i]; s += t.minute[i + 1]; }
      if (s >= 59) t.best = Math.max(t.best, e / s);
      t.low = state.power < at.watts * 0.75 ? t.low + dt : 0;
      if (t.low > 8 && trainer.connected) { finishRampTest(); setWorkout(false); }
    }
  }
  // The ride is over at the end of the route. A workout still running carries on round again, and the summary
  // comes when it ends, or at once if it ends on this step.
  if ((reachedEnd && !state.workout) || (state.routeDone && !state.workout)) finishRide();
  else if (reachedEnd) state.routeDone = true;
  if (state.finished) return { at: null, altitude };
  state.sendTimer += dt;
  if (trainer.connected && state.sendTimer >= 1) {
    state.sendTimer = 0;
    if (at && !state.freeGears) trainer.setTargetPower(at.watts);
    else if (trainer.native) trainer.setSimulation((state.sentGrade = 0));
    else trainer.setSimulation((state.sentGrade = trainerGrade(state.speed, 0, riderKg(), altitude, GEARS[state.gear], physicalRatio(), 1)));
  }
  return { at, altitude };
}

// Gradient colours, as on a climb profile: blue downhill, then green, yellow, orange, red as it steepens.
const gradeColour = (g) => (g < -1 ? '#6fb3ff' : g < 3 ? '#e9eef3' : g < 6 ? '#ffd23f' : g < 9 ? '#ff9a2e' : '#ff4d4d');

// Workout panel: target, zone, time left and coaching, plus a countdown and beeps at each change.
function showWorkout(at) {
  const w = state.workout, z = zoneOf(at.watts / ftp());
  $('t-label').textContent = `${w.name} · step ${at.index + 1} of ${w.steps.length}`;
  $('t-total').textContent = w.test ? `${fmt(state.workoutTime)} in` : `${fmt(w.seconds - state.workoutTime)} to go`;
  $('t-zone').textContent = `Zone ${z.n} · ${z.name}`;
  $('t-zone').style.color = z.colour;
  $('t-watts').textContent = `${at.watts} W`;
  $('t-left').textContent = fmt(at.left);
  if (!(state.test && state.test.best && at.index === w.steps.length - 1)) $('t-text').textContent = at.step.text;
  if (at.next) {
    const nz = zoneOf(stepWatts(at.next, ftp(), 0) / ftp());
    $('t-next').textContent = `Next: ${fmt(at.next.seconds)} at ${stepWatts(at.next, ftp(), 0)} W (zone ${nz.n}, ${nz.name.toLowerCase()})`;
  } else $('t-next').textContent = 'Last step';
  if (state.test?.best) $('t-next').textContent += ` · best minute so far ${Math.round(state.test.best)} W`;
  // Countdown over the last five seconds of a step: a tick each second, louder for the last three, then a chime
  // that rises before a harder step and falls before an easier one. The coach announces what is coming.
  const s = Math.ceil(at.left);
  $('t-left').style.color = s <= 5 && at.next ? '#ffb454' : '';
  $('t-left').style.transform = s <= 5 && at.next ? `scale(${1.12 - (at.left % 1) * 0.12})` : '';
  if (at.next && s <= 5 && s !== lastBeep) { beep(s <= 3 ? 880 : 660, s <= 3 ? 160 : 90, s <= 3 ? 0.28 : 0.14); lastBeep = s; }
  if (at.next && s === 12 && lastSaid !== `next${at.index}`) {
    lastSaid = `next${at.index}`;
    const nw = stepWatts(at.next, ftp(), 0), nz = zoneOf(nw / ftp());
    say(`Next: ${spokenTime(at.next.seconds)} at ${nw} watts, zone ${nz.n}.`);
  }
  if (at.index !== lastStep) {
    if (lastStep >= 0) chime(at.watts >= (lastWatts || 0));
    lastStep = at.index;
    lastBeep = -1;
    if (lastSaid !== `now${at.index}`) { lastSaid = `now${at.index}`; say(`${spokenTime(at.step.seconds)}. ${at.step.text}`); }
  }
  lastWatts = at.watts;
  if (!chartImage) drawWorkoutChart();
  if (chartImage) {
    const g = chart.getContext('2d');
    g.putImageData(chartImage, 0, 0);
    g.fillStyle = '#fff';
    g.fillRect((state.workoutTime / w.seconds) * chart.width - 2, 0, 4, chart.height);
  }
}

let last = performance.now(), miniTick = 0, logTick = 0;
function frame(now) {
  const r = state.route;
  if (!r) return;
  let dt = Math.min(0.1, (now - last) / 1000);
  const frameDt = dt;
  last = now;
  let info;
  if (state.finished) {
    info = { at: null, altitude: r.here().ele };
  } else if (state.paused) {
    // Starts by itself once the rider has pedalled steadily for two seconds.
    const watts = trainer.connected ? trainer.power : 0;
    state.pedalling = watts > 30 ? state.pedalling + dt : 0;
    $('start-go').disabled = needTrainer() && !trainer.connected;
    $('start-note').textContent = trainer.connected ? `Press Start, or just start pedalling (${Math.round(watts)} W).` : needTrainer() ? 'Waiting for your power trainer. The ride cannot start without it.' : 'Press Start. Power comes from the test slider until a trainer is paired.';
    if (state.pedalling > 2 && !state.demo) setPaused(false);
    info = { at: null, altitude: r.here().ele };
  } else do { const d = Math.min(0.25, dt); info = simulate(d); dt -= d; } while (dt > 0.001 && !state.finished);
  updateStreetView(now, r, frameDt);
  updateMetronome(now, frameDt);

  // Dashboard.
  const kg = riderKg(), zone = zoneOf(state.power / ftp());
  $('h-power').textContent = Math.round(state.power);
  $('h-zone').textContent = state.power > 0 ? `Zone ${zone.n} · ${zone.name}` : '';
  $('h-zone').style.color = zone.colour;
  $('h-wkg').textContent = (state.power / kg).toFixed(1);
  $('h-avg').textContent = state.time > 1 ? Math.round((state.kj * 1000) / state.time) : 0;
  $('h-speed').textContent = (state.speed * 3.6 * state.travel).toFixed(1);
  $('h-dist').textContent = (r.odometer / 1000).toFixed(1);
  $('h-climb').textContent = Math.round(state.climbed);
  $('h-time').textContent = fmt(state.time);
  $('h-alt').textContent = Math.round(info.altitude);
  $('h-kcal').textContent = Math.round(kcalFromKj(state.kj));
  const g = r.grade() * 100;
  $('grade-badge').textContent = `${g > 0.05 ? '▲' : g < -0.05 ? '▼' : ''}${Math.abs(g).toFixed(1)}%`;
  $('grade-badge').style.color = gradeColour(g);
  if (info.at) showWorkout(info.at);

  if (trainer.connected && now - logTick > 2000) { // a regular snapshot for troubleshooting
    logTick = now;
    const rpm = cadence();
    logEvent('ride', { speedKmh: +(state.speed * 3.6).toFixed(1), gradePct: +g.toFixed(1), sentGradePct: state.sentGrade && +state.sentGrade.toFixed(2), gear: state.gear + 1, autoGear: state.autoGear, cadence: rpm && Math.round(rpm), workout: state.workout?.name });
  }
  if (now - miniTick > 150) { miniTick = now; updateMinimap(r); }
  if (document.activeElement !== $('scrub')) $('scrub').value = r.progress;
  const p = r.here();
  if (overviewImage) {
    const gm = overview.getContext('2d');
    gm.putImageData(overviewImage, 0, 0);
    gm.fillStyle = '#fff';
    gm.beginPath();
    gm.arc(p.lng * overviewFit.k0 * overviewFit.k + overviewFit.ox, -p.lat * overviewFit.k + overviewFit.oy, 7, 0, 7);
    gm.fill();
  }
  if (profileImage) {
    const gp = profile.getContext('2d');
    gp.putImageData(profileImage, 0, 0);
    gp.fillStyle = '#fff';
    gp.fillRect(r.progress * profile.width - 2, 0, 4, profile.height);
  }
}
const loop = (now) => { requestAnimationFrame(loop); frame(now); };
requestAnimationFrame(loop);
state.tick = () => frame(performance.now()); // steps one frame by hand; used for testing while the page is in the background
state.devices = { trainer, pods }; // for testing from the console
$('loading').style.display = 'none';
showGear(false);
const params = new URLSearchParams(location.search);
if (params.get('demo')) startDemo(params); else planner.open(false);
