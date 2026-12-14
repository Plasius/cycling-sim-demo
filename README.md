# Cycling Sim

**Indoor cycling through real Budapest streets.** A browser app that drives a smart trainer over Bluetooth, follows a route through Google Street View photos, and changes the resistance with the road's real gradient. Built for my own trainer and my own winter rides.

![Riding the Óbuda Danube path in Street View](docs/screenshots/cycling-ride.png)

| Plan a ride | What it does |
|---|---|
| ![Route planner with workouts and the Óbuda – Római-part route](docs/screenshots/cycling-planner.png) | • Pick a **workout** (ten 20–25 min zone sessions, an FTP ramp test) and a **route**: six built-in Budapest rides, or draw your own on the map.<br>• **Trainer control** over Web Bluetooth: FTMS for any smart trainer, or Zwift's own protocol for "Zwift Ready" trainers.<br>• **Virtual gears** from a Zwift Click controller, decoded from its protobuf messages.<br>• **Physics**: speed from power, weight, rolling resistance and drag (CdA set from the rider's height and weight).<br>• **Street View** moves along the route as you ride, with a minimap and an elevation profile.<br>• A **Mac app** (Electron) that finds the trainer and the controller by itself, with no pairing dialogs. |

## Quick start

Needs Python 3 and Chrome or Edge (Web Bluetooth).

```bash
git clone https://github.com/Plasius/cycling-sim-demo.git && cd cycling-sim-demo
python3 serve.py            # serves http://localhost:8123
```

Open <http://localhost:8123> in Chrome. Without a trainer you can still plan routes and look around. Pick **Pick manually** to connect a trainer.

**Street View (optional).** Create a Google Maps JavaScript API key, then either paste it in the app's **Menu** or save it next to the app:

```bash
cp config.example.json config.local.json   # then put your key in it (git ignores this file)
```

The local server counts panoramas per month (`usage.json`), so the app stops before Google's free monthly allowance runs out.

**Mac app (optional).**

```bash
cd desktop-app && npm install && npx install-electron && npm run build
```

## How it works

```mermaid
flowchart LR
  subgraph Browser["Browser app (vanilla JS modules)"]
    P[planner.js<br/>Leaflet + BRouter] --> R[route.js<br/>position, heading, grade]
    R --> M[main.js<br/>ride loop + HUD]
    W[workouts.js<br/>zones, targets] --> M
    PH[physics.js<br/>power → speed] --> M
  end
  T[(Smart trainer)] <-- "FTMS / Zwift protocol<br/>ftms.js" --> M
  C[(Zwift Click)] -- "protobuf<br/>zwift.js" --> M
  M -- panoramas --> SV[Google Street View]
  M -- diagnostics, usage --> S[serve.py<br/>local server]
```

| File | What it does |
|---|---|
| `src/ftms.js` | Trainer connection. Zwift mode sends the virtual gear and grade and the trainer computes resistance. FTMS mode folds the gear into the simulated grade. |
| `src/zwift.js`, `src/protobuf.js` | Zwift's Bluetooth protocol for Click/Play controllers and Zwift Ready trainers, with a minimal protobuf codec. Byte layouts follow the open-source projects vshift and zwiftplay. |
| `src/physics.js` | Rolling resistance, aerodynamic drag and gravity. Gear ratios and cadence. |
| `src/route.js` | Distance → position, heading and elevation along a route. |
| `src/workouts.js` | Seven-zone power model, structured workouts, kcal from mechanical work (24 % efficiency). |
| `src/planner.js` | The planning screen: OpenStreetMap tiles, bike routing through BRouter. |
| `routes/` | Built-in Budapest routes as `[lon, lat, elevation]` points. |
| `desktop-app/` | Electron wrapper that auto-connects the trainer and the controller. |

## How I built it

I built it with **Claude Code** in November–December 2026 and tested it on my own trainer (a Van Rysel D100 with a Zwift Click). The hard part was not writing code but checking that it really worked. Bluetooth behaves differently on each trainer and browser, so the app writes every connection step to a diagnostics log (`trainer-log.jsonl`). I judged each change by what that log and the real trainer showed, not by whether the code looked right. The Street View usage counter is there because the free API quota is easy to burn through by accident.

*This public copy leaves out my ride logs, my API key and a route that started at a private address.*
