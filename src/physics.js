const G = 9.81;
const CRR = 0.005; // smooth asphalt
export const ROLLING = { gravel: 0.012, paved: 0.008 }; // other surfaces, by name
let CDA = 0.32; // drag area in m²; set from the rider's height and weight
export const setCdA = (v) => { CDA = v; };
export const BIKE_KG = 11;

// Zwift's 24 virtual gears, as front/rear ratios, from very easy to very hard. Gear 12 (2.4) is the usual start.
export const GEARS = [0.75, 0.87, 0.99, 1.11, 1.23, 1.38, 1.53, 1.68, 1.86, 2.04, 2.22, 2.4,
  2.61, 2.82, 3.03, 3.24, 3.49, 3.74, 3.99, 4.24, 4.54, 4.84, 5.14, 5.49];
export const REF_GEAR = 11;

function airDensity(altitude) {
  return 1.225 * Math.exp(-altitude / 8500);
}

// Resisting force in newtons at speed v (m/s) on a slope (grade as a fraction).
export function resistance(v, grade, riderKg, altitude, crr = CRR) {
  const m = riderKg + BIKE_KG;
  return m * G * (grade + crr) + 0.5 * airDensity(altitude) * CDA * v * v;
}

// Advance speed by dt seconds given pedalling power in watts.
export function stepSpeed(v, power, grade, riderKg, altitude, dt, crr) {
  const m = riderKg + BIKE_KG;
  // Pedal force is power over speed, limited at very low speed (where it would be infinite) to what legs can push.
  // The limit is low enough not to launch the bike, and high enough that slow, steep climbing never stalls.
  const drive = Math.min(power / Math.max(v, 0.3), 900);
  const a = (drive - resistance(v, grade, riderKg, altitude, crr)) / m;
  return Math.min(25, Math.max(0, v + a * dt));
}

// FTMS mode: the grade (percent) to send so the trainer feels like the virtual gear.
// The trainer's flywheel turns with the real chainring and cog (`physicalRatio`); the virtual bike moves at
// `ratio / physicalRatio` times that speed, so the trainer must push back that many times harder.
export function trainerGrade(v, grade, riderKg, altitude, ratio, physicalRatio, difficulty, crr) {
  const m = riderKg + BIKE_KG;
  const force = resistance(v, grade * difficulty, riderKg, altitude, crr);
  return (ratio / physicalRatio) * (force / (m * G)) * 100;
}

// Steady speed (m/s) on flat road that a given power holds, found by halving the search range.
export function steadySpeed(power, riderKg, altitude = 100) {
  let lo = 0, hi = 30;
  for (let i = 0; i < 40; i++) {
    const v = (lo + hi) / 2;
    if (resistance(v, 0, riderKg, altitude) * v > power) hi = v; else lo = v;
  }
  return lo;
}

// Pedalling pace (revolutions per minute) that holds `power` on flat road in a virtual gear, on a 2.1 m wheel.
export const pedalRpm = (power, riderKg, ratio) => (steadySpeed(power, riderKg) / (ratio * 2.1)) * 60;
