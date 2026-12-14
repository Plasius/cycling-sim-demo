// The "plan your ride" screen: a map with popular Budapest routes and routes you draw yourself.
// Uses Leaflet (global `L`) with OpenStreetMap tiles, and BRouter for bike routing.
const $ = (id) => document.getElementById(id);
const ROUTER = (points, style) =>
  `https://brouter.de/brouter?lonlats=${points.map((p) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`).join('|')}&profile=${style}&alternativeidx=0&format=geojson`;

export async function createPlanner(onChoose) {
  const map = L.map('planner-map', { zoomControl: true }).setView([47.503, 19.04], 12); // Budapest
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18, attribution: '© OpenStreetMap contributors',
  }).addTo(map);
  const line = L.polyline([], { color: '#1f6fff', weight: 5, opacity: 0.9 }).addTo(map);
  const pins = L.layerGroup().addTo(map);
  const popular = (await (await fetch('routes/index.json', { cache: 'no-cache' })).json()).filter((r) => r.city === 'budapest');
  let choice = null; // what the Ride button will start
  let points = []; // own route: [lon, lat] points clicked on the map
  let request = 0;

  const setChoice = (next, summary) => {
    choice = next;
    $('planner-summary').textContent = summary;
    $('planner-ride').disabled = !next;
    $('planner-ride').textContent = next ? '▶  Ride this route' : 'Pick a route to ride';
  };
  const mark = (id) => document.querySelectorAll('#planner-list button').forEach((b) => b.classList.toggle('on', b.dataset.id === id));
  const clearOwn = () => { points = []; pins.clearLayers(); };

  async function pickPopular(r) {
    clearOwn();
    mark(r.id);
    setChoice(null, 'Loading…');
    const data = await (await fetch(`routes/${r.id}.json`, { cache: 'no-cache' })).json();
    line.setLatLngs(data.coords.map(([lon, lat]) => [lat, lon]));
    map.fitBounds(line.getBounds(), { padding: [40, 40] });
    setChoice({ name: r.name, coords: data.coords }, `${r.name} · ${r.km} km · ${r.up} m of climbing`);
  }

  async function refreshOwn() {
    mark('');
    pins.clearLayers();
    points.forEach(([lon, lat], i) => L.circleMarker([lat, lon], {
      radius: 7, color: '#fff', weight: 2, fillOpacity: 1, fillColor: i === 0 ? '#1faa59' : i === points.length - 1 ? '#d6352b' : '#1f6fff',
    }).addTo(pins));
    line.setLatLngs([]);
    if (!points.length) return setChoice(null, 'Pick a route from the list, or click the map to place your own start.');
    if (points.length === 1) return setChoice(null, 'Start placed. Click where you want to ride to; add more points to shape the route.');
    const mine = ++request;
    setChoice(null, 'Finding a bike route…');
    try {
      const res = await fetch(ROUTER(points, $('planner-style').value));
      if (!res.ok) throw new Error(await res.text());
      const feature = (await res.json()).features[0];
      if (mine !== request) return;
      const coords = feature.geometry.coordinates.map((c) => [c[0], c[1], c[2] ?? 0]); // longitude, latitude, elevation
      line.setLatLngs(coords.map(([lon, lat]) => [lat, lon]));
      const km = (Number(feature.properties['track-length']) / 1000).toFixed(1);
      setChoice({ name: 'your route', coords }, `Your route · ${km} km · ${feature.properties['filtered ascend']} m of climbing`);
    } catch (err) {
      if (mine === request) setChoice(null, 'No bike route found between those points. Try moving one closer to a road.');
    }
  }

  for (const r of popular) {
    const b = document.createElement('button');
    b.dataset.id = r.id;
    b.innerHTML = '<b></b><span></span>';
    b.firstChild.textContent = r.name;
    b.lastChild.textContent = `${r.country} · ${r.km} km · ${r.up} m up`;
    b.addEventListener('click', () => pickPopular(r));
    $('planner-list').append(b);
    L.circleMarker([r.start[1], r.start[0]], { radius: 6, color: '#fff', weight: 2, fillColor: '#1f6fff', fillOpacity: 1 })
      .addTo(map).bindTooltip(r.name).on('click', (e) => { L.DomEvent.stopPropagation(e); pickPopular(r); });
  }
  map.on('click', (e) => { points.push([e.latlng.lng, e.latlng.lat]); refreshOwn(); });
  $('planner-style').addEventListener('change', refreshOwn);
  $('planner-undo').addEventListener('click', () => { points.pop(); refreshOwn(); });
  $('planner-clear').addEventListener('click', () => { clearOwn(); refreshOwn(); });
  $('planner-ride').addEventListener('click', () => { if (choice) { $('planner').style.display = 'none'; onChoose(choice); } });
  $('planner-close').addEventListener('click', () => { $('planner').style.display = 'none'; });
  refreshOwn();

  return {
    open(canClose) {
      $('planner').style.display = 'flex';
      $('planner-close').style.display = canClose ? '' : 'none';
      map.invalidateSize();
    },
  };
}
