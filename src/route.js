// A ride along a route: position, heading and elevation at any distance along it.
// Coordinates are [longitude, latitude, elevation in metres]; elevation may be missing (then it is flat).
const R = 6371000;
const rad = (d) => (d * Math.PI) / 180;
export function metresBetween(a, b) {
  const dLat = rad(b[1] - a[1]), dLon = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// Compass bearing from a to b, in degrees clockwise from north.
function bearingBetween(a, b) {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

const STEP = 10; // metres between resampled points

export function createRoute(coords) {
  // Resample to even spacing so distance, gradient and the photo spacing behave the same everywhere.
  const pts = [coords[0]];
  let carry = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i], b = coords[i + 1], len = metresBetween(a, b);
    if (len < 0.01) continue;
    let t = STEP - carry;
    for (; t < len; t += STEP) {
      const f = t / len;
      pts.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, (a[2] ?? 0) + ((b[2] ?? 0) - (a[2] ?? 0)) * f]);
    }
    carry = len - (t - STEP);
  }
  pts.push(coords[coords.length - 1]);
  const n = pts.length, cum = new Float64Array(n), ele = new Float32Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + metresBetween(pts[i - 1], pts[i]);
  // Smooth the elevation a little: map heights jump at bridges and building edges.
  for (let i = 0; i < n; i++) {
    let s = 0, c = 0;
    for (let k = Math.max(0, i - 3); k <= Math.min(n - 1, i + 3); k++) { s += pts[k][2] ?? 0; c++; }
    ele[i] = s / c;
  }
  const length = cum[n - 1];
  let s = 0; // distance along the route

  const index = (d) => {
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= d) lo = mid; else hi = mid; }
    return lo;
  };
  const at = (d) => {
    const dd = Math.max(0, Math.min(length, d)), i = Math.min(n - 2, index(dd));
    const f = (dd - cum[i]) / Math.max(0.001, cum[i + 1] - cum[i]), a = pts[i], b = pts[i + 1];
    return { lng: a[0] + (b[0] - a[0]) * f, lat: a[1] + (b[1] - a[1]) * f, ele: ele[i] + (ele[i + 1] - ele[i]) * f };
  };

  return {
    length,
    points: pts, // for drawing the route on maps
    elevation: ele,
    odometer: 0,
    get position() { return s; },
    get progress() { return s / length; },
    // Moves along by `m` metres; at the end the route starts again. Returns true on the step that reaches the end.
    advance(m) { s += m; this.odometer += m; if (s < length) return false; s -= length; return true; },
    jump(d) { s = Math.max(0, Math.min(length - 1, d)); },
    here() { return at(s); },
    // Direction of travel, looking a little ahead so corners turn smoothly.
    bearing() { const a = at(s), b = at(Math.min(length, s + 25)); return bearingBetween([a.lng, a.lat], [b.lng, b.lat]); },
    grade() { const a = at(Math.max(0, s - 20)), b = at(Math.min(length, s + 20)); return (b.ele - a.ele) / Math.max(1, Math.min(length, s + 20) - Math.max(0, s - 20)); },
  };
}
