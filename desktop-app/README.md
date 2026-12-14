# Cycling Sim, Mac app

An Electron wrapper (Apple Silicon) around the web app in the folder above. The web app's files are used as they are.

**App:** `dist/Cycling Sim-darwin-arm64/Cycling Sim.app` (double-click; it can be moved to Applications). A copy is on the Desktop;
rebuilding does not update that copy. The app needs the `cycling-sim` folder to stay where it was when built.

## What it does
- Uses the sim's server on port 8123 if one is running, else starts `serve.py` and stops it again on quit.
- Looks for the trainer (name starting `VANRYSEL`) and a Zwift Click pod, and connects them with no picker or clicks.
  It keeps looking until they appear, taking turns between them. The second pod is only looked for if the first one
  turned out to be the right pod.
- Closing the window quits the app and frees the trainer.

## Before the first ride
- Close the sim's tab in Chrome. A trainer or pod connected there is invisible to the app.
- Allow Bluetooth (and the Desktop folder) if macOS asks.
- Settings saved in Chrome do not carry over. Re-enter in Menu: height, weight, FTP, chainring teeth, daily intake,
  ride burn, and any switches you had changed (metronome, sounds, voice coach, auto gears, photo interval).
  The Street View key is read from `config.local.json`; it only needs typing if you had entered a different one in
  Chrome's menu.

## Rebuild
Needed after changing files in this folder, not after changing the web app.

```bash
npm install
npx install-electron
npm run build
```

The build is signed for this Mac only (ad hoc), so macOS may ask for permissions again after a rebuild.

## Troubleshooting
Log of the last launch: `~/Library/Application Support/Cycling Sim/app.log`.
If it never finds anything: System Settings → Privacy & Security → Bluetooth → Cycling Sim must be on.

Test switches (`open -n "Cycling Sim.app" --args …`): `--no-connect`, `--ble-dry-run` (scan and log only),
`--offline-test` (no Google Maps, no diagnostics log).
