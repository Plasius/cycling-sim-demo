// Structured workouts: ten 20–25 minute zone sessions, an FTP ramp test, and plans sized to a calorie target.
// Intensity is set as a share of FTP, using the usual seven-zone power model.
// Energy burned is estimated from mechanical work at 24% gross efficiency.
const KCAL_PER_KJ = 1 / (4.184 * 0.24);
export const kcalFromKj = (kj) => kj * KCAL_PER_KJ;

export const ZONES = [
  { n: 1, name: 'Recovery', upTo: 0.55, colour: '#8a94a3' },
  { n: 2, name: 'Endurance', upTo: 0.75, colour: '#3d8bff' },
  { n: 3, name: 'Tempo', upTo: 0.9, colour: '#2fbf71' },
  { n: 4, name: 'Threshold', upTo: 1.05, colour: '#f5c12e' },
  { n: 5, name: 'VO2 max', upTo: 1.2, colour: '#ff8a1f' },
  { n: 6, name: 'Anaerobic', upTo: Infinity, colour: '#ff3b4e' },
];
export const zoneOf = (fraction) => ZONES.find((z) => fraction <= z.upTo);

// Step builders. Minutes, share of FTP, optional cadence range and coaching text.
const step = (min, pct, text, cad) => ({ seconds: Math.round(min * 60), pct, text, cad });
const ramp = (min, from, to, text, cad) => ({ seconds: Math.round(min * 60), pct: from, to, text, cad });
const repeat = (n, steps) => Array.from({ length: n }, () => steps).flat();
const SPIN = [85, 95];
const warmUp = (min = 5, top = 0.7) => ramp(min, 0.45, top, 'Warm up. Start very easy and let the effort rise on its own.', SPIN);
const coolDown = (min = 4) => ramp(min, 0.55, 0.4, 'Cool down. Easy spinning, let your heart rate come down.', SPIN);
const ease = (min) => step(min, 0.5, 'Recover. Spin easy and breathe deeply.', SPIN);

const ZONE_WORKOUTS = [
  { id: 'recovery', name: 'Recovery Spin', about: 'Very easy riding to help the legs recover. Good the day after a hard session.', steps: [
    step(5, 0.48, 'Easy spin. No pressure on the pedals at all.', SPIN),
    step(10, 0.55, 'Stay relaxed. You should be able to hold a full conversation.', SPIN),
    step(5, 0.45, 'Wind down. Loose shoulders, light hands.', SPIN)] },
  { id: 'endurance', name: 'Endurance Base', about: 'Steady zone 2: the riding that builds your aerobic engine and burns fat.', steps: [
    warmUp(5, 0.65),
    step(15, 0.7, 'Zone 2. Smooth, round pedal strokes; you could still talk in full sentences.', SPIN),
    coolDown(5)] },
  { id: 'tempo', name: 'Tempo Builder', about: 'Three blocks of tempo: comfortably hard, steady pressure.', steps: [
    warmUp(5),
    ...repeat(3, [step(4, 0.82, 'Tempo. Comfortably hard: short sentences only. Keep it steady.', [85, 95]), ease(1)]),
    coolDown(5)] },
  { id: 'sweetspot', name: 'Sweet Spot 2×7', about: 'Just under threshold: the most training for the least fatigue.', steps: [
    warmUp(5, 0.75),
    step(7, 0.9, 'Sweet spot. Hard but sustainable. Settle your breathing into a rhythm.', [85, 95]),
    ease(2),
    step(7, 0.9, 'Second block. Same effort; stay smooth when it starts to bite.', [85, 95]),
    coolDown(3)] },
  { id: 'threshold', name: 'Threshold Taster', about: 'Three short blocks right at FTP, to learn what threshold feels like.', steps: [
    warmUp(5, 0.75),
    step(1, 0.95, 'Opener. A minute just below threshold to wake the legs up.', [90, 100]),
    ...repeat(3, [step(3, 1.0, 'Threshold. Focused and steady: no surges, no fading.', [88, 98]), step(2, 0.5, 'Recover. Spin easy, drink something.', SPIN)]),
    coolDown(4)] },
  { id: 'vo2', name: 'VO2 Minutes', about: 'Six one-minute efforts above threshold. Hard, short, and very effective.', steps: [
    warmUp(6, 0.75),
    ...repeat(6, [step(1, 1.18, 'Hard! Strong but smooth. Hold it until the beep.', [95, 105]), step(1, 0.5, 'Recover. Easy spin, deep breaths.', SPIN)]),
    coolDown(4)] },
  { id: 'overunder', name: 'Over-Unders', about: 'Alternating just under and just over threshold, to teach the body to clear lactate.', steps: [
    warmUp(5, 0.75),
    ...repeat(2, [
      step(1, 0.95, 'Under: just below threshold. Find your rhythm.', [88, 96]),
      step(1, 1.08, 'Over: lift the pace a little. It will sting.', [92, 100]),
      step(1, 0.95, 'Under again. Hold steady while you recover on the bike.', [88, 96]),
      step(1, 1.08, 'Over: last push of this set.', [92, 100]),
      step(2, 0.5, 'Recover. Spin easy.', SPIN)]),
    step(3, 0.7, 'Steady zone 2 to finish the work.', SPIN),
    coolDown(4)] },
  { id: 'cadence', name: 'Cadence Drills', about: 'Easy power, fast legs. Improves pedalling efficiency.', steps: [
    warmUp(4, 0.65),
    ...repeat(6, [step(0.5, 0.65, 'Spin up! Pedal as fast as you smoothly can; keep your hips still on the saddle.', [105, 115]), step(1.5, 0.65, 'Back to your normal pedalling. Stay relaxed.', SPIN)]),
    coolDown(4)] },
  { id: 'pyramid', name: 'Pyramid', about: 'Efforts that climb from tempo to threshold and back down.', steps: [
    warmUp(5),
    step(1, 0.8, 'Pyramid step 1: tempo.', [85, 95]), ease(1),
    step(2, 0.9, 'Step 2: sweet spot.', [85, 95]), ease(1),
    step(3, 1.0, 'The top: threshold for three minutes. Stay calm.', [88, 98]), ease(1),
    step(2, 0.9, 'Coming down: sweet spot.', [85, 95]), ease(1),
    step(1, 0.8, 'Last step: tempo. Nearly there.', [85, 95]),
    coolDown(5)] },
  { id: 'climb', name: 'Climbing Strength', about: 'Lower cadence, higher pressure, like a long climb. Builds strength on the bike.', steps: [
    warmUp(5, 0.7),
    ...repeat(3, [step(4, 0.85, 'Climb. Slow, strong pedal strokes; push through the whole stroke. Stay seated.', [65, 75]), step(1.5, 0.5, 'Over the top. Spin easy.', SPIN)]),
    coolDown(3.5)] },
];

// Ramp test: one minute steps that rise by 20 W until you cannot hold the target. FTP is 75% of the best minute.
const RAMP_TEST = {
  id: 'ramp', name: 'Ramp FTP Test', test: true,
  about: 'Finds your FTP, which sets every other workout. Ride until you cannot keep the target, usually 15 to 25 minutes.',
  steps: [
    { seconds: 300, watts: 100, text: 'Warm up gently. After this the target rises 20 W every minute. Ride until you cannot hold it.', cad: SPIN },
    ...Array.from({ length: 22 }, (_, i) => ({ seconds: 60, watts: 120 + i * 20, test: true, text: i < 6 ? 'Steady. This should still feel manageable.' : i < 10 ? 'Getting hard. Keep your legs turning rather than grinding.' : 'Give everything. Keep going until you truly cannot hold it.', cad: [85, 100] })),
    { seconds: 300, watts: 90, text: 'Done! Cool down and spin easy.', cad: SPIN },
  ],
};

// Plans sized to a calorie target (the earlier feature), built around a repeated block.
const KCAL_PLANS = {
  'kcal-endurance': { name: 'Calorie target: endurance', warm: [[5, 0.5], [5, 0.6]], block: [[10, 0.68]], cool: [[5, 0.5]] },
  'kcal-tempo': { name: 'Calorie target: tempo blocks', warm: [[5, 0.5], [5, 0.65]], block: [[15, 0.8], [5, 0.55]], cool: [[5, 0.5]] },
  'kcal-sweetspot': { name: 'Calorie target: sweet spot', warm: [[5, 0.5], [5, 0.65]], block: [[10, 0.9], [5, 0.55]], cool: [[5, 0.5]] },
};

const BY_ID = Object.fromEntries([...ZONE_WORKOUTS, RAMP_TEST].map((w) => [w.id, w]));
const minutes = (w) => Math.round(w.steps.reduce((s, st) => s + st.seconds, 0) / 60);
export const WORKOUT_GROUPS = [
  { label: 'Zone workouts (20–25 min)', items: ZONE_WORKOUTS.map((w) => ({ id: w.id, name: `${w.name} · ${minutes(w)} min` })) },
  { label: 'Test', items: [{ id: 'ramp', name: 'Ramp FTP Test · about 20 min' }] },
  { label: 'Calorie target', items: Object.entries(KCAL_PLANS).map(([id, p]) => ({ id, name: p.name })) },
];

// Target watts for a step `into` seconds after it began.
export function stepWatts(st, ftp, into) {
  if (st.watts) return st.watts;
  const pct = st.to === undefined ? st.pct : st.pct + ((st.to - st.pct) * into) / st.seconds;
  return Math.round(pct * ftp);
}

// Returns { id, name, about, test, steps, seconds, kcal } with every step's target in watts for this FTP.
export function buildWorkout(id, ftp, targetKcal) {
  let w;
  if (KCAL_PLANS[id]) {
    const plan = KCAL_PLANS[id];
    const stepKcal = ([min, frac]) => kcalFromKj((min * 60 * frac * ftp) / 1000);
    const fixed = [...plan.warm, ...plan.cool].reduce((s, st) => s + stepKcal(st), 0);
    const blockKcal = plan.block.reduce((s, st) => s + stepKcal(st), 0);
    let remaining = Math.max(0, targetKcal - fixed);
    const main = [];
    while (remaining >= blockKcal) { main.push(...plan.block); remaining -= blockKcal; }
    if (remaining > 0) main.push([remaining / stepKcal([1, 0.65]), 0.65]);
    w = { id, name: plan.name, about: `Sized to burn about ${targetKcal} kcal.`,
      steps: [...plan.warm, ...main, ...plan.cool].map(([min, pct]) => step(min, pct, 'Hold the target and keep a smooth cadence.', SPIN)) };
  } else w = BY_ID[id] || BY_ID.endurance;
  const steps = w.steps.map((st) => ({ ...st }));
  const seconds = steps.reduce((s, st) => s + st.seconds, 0);
  const kj = steps.reduce((s, st) => s + (st.seconds * (stepWatts(st, ftp, 0) + stepWatts(st, ftp, st.seconds))) / 2000, 0);
  return { ...w, steps, seconds, kcal: kcalFromKj(kj) };
}

// Where the workout is `t` seconds in: the step, its target, time left in it, and the next step. Null when finished.
export function stepAt(workout, t, ftp) {
  let start = 0;
  for (let i = 0; i < workout.steps.length; i++) {
    const st = workout.steps[i];
    if (t < start + st.seconds) {
      return { index: i, step: st, watts: stepWatts(st, ftp, t - start), left: start + st.seconds - t, next: workout.steps[i + 1] || null };
    }
    start += st.seconds;
  }
  return null;
}
