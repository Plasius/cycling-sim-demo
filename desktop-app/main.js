// Mac app around the cycling sim. It serves the web app with its own serve.py, shows it in a window, and
// connects the trainer and the Zwift Click pods by itself, with no device picker and no pairing clicks.
//
// Command line switches, for testing:
//   --no-connect    never scan or connect
//   --ble-dry-run   scan and log what is found, but never connect
//   --offline-test  block Google Maps (no Street View quota used) and the web app's diagnostics log
const { app, BrowserWindow, ipcMain, session, shell, dialog } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = 8123;
const ORIGIN = `http://localhost:${PORT}`;
const has = (name) => process.argv.includes(`--${name}`);
const noConnect = has('no-connect');
const dryRun = has('ble-dry-run');
const offlineTest = has('offline-test');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- log ----------
// userData/app.log, started afresh on each launch. API keys are blanked in case an error message quotes one.
let logFile = null;
function log(...parts) {
  const text = parts.join(' ').replace(/([?&]key=)[^&\s"']+/g, '$1…').replace(/AIza[\w-]{20,}/g, 'AIza…');
  const line = `${new Date().toISOString()} ${text}`;
  console.log(line);
  try { if (logFile) fs.appendFileSync(logFile, line + '\n'); } catch { /* logging is optional */ }
}

// ---------- the web app and its server ----------
const isSimRoot = (dir) => !!dir && ['serve.py', 'index.html'].every((f) => fs.existsSync(path.join(dir, f)));

// The folder holding the web app: next to or above this app, else where it was when the app was built (so the
// .app can be moved, for example into Applications).
function findSimRoot() {
  if (isSimRoot(process.env.CYCLING_SIM_ROOT)) return process.env.CYCLING_SIM_ROOT;
  for (let dir = app.getAppPath(), i = 0; i < 8; i++, dir = path.dirname(dir)) if (isSimRoot(dir)) return dir;
  try {
    const built = require('./sim-root.json').root;
    if (isSimRoot(built)) return built;
  } catch { /* running unpackaged */ }
  return null;
}

// 'sim' if the sim's server answers on the port, 'other' if something else does, 'none' if nothing listens.
function probeServer() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/usage', timeout: 2000 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        try { resolve('streetView' in JSON.parse(body) ? 'sim' : 'other'); } catch { resolve('other'); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve('other'); });
    req.on('error', (err) => resolve(err.code === 'ECONNREFUSED' ? 'none' : 'other'));
  });
}

let server = null; // only set for a server this app started; one that was already running is left alone
let starting = null;
function ensureServer() {
  starting ||= (async () => {
    const found = await probeServer();
    if (found === 'sim') return;
    if (found === 'other') throw new Error(`Something else is using port ${PORT}.`);
    const root = findSimRoot();
    if (!root) throw new Error('The cycling sim folder (with serve.py) was not found. Rebuild the app from desktop-app.');
    // Apps opened from Finder get a very short PATH, so the usual places are tried one by one.
    const python = ['/Library/Frameworks/Python.framework/Versions/Current/bin/python3', '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3', '/usr/bin/python3'].find((p) => fs.existsSync(p));
    if (!python) throw new Error('Python 3 was not found.');
    log('server: starting serve.py with', python);
    const child = spawn(python, [path.join(root, 'serve.py')], { cwd: root, stdio: 'ignore' });
    server = child;
    child.on('error', (err) => log('server: could not start:', err.message));
    child.on('exit', (code) => { log('server: stopped, code', code); if (server === child) server = null; });
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      if ((await probeServer()) === 'sim') return;
    }
    throw new Error('serve.py did not start. If macOS asked for access to your Desktop folder, allow it and open the app again.');
  })().finally(() => { starting = null; });
  return starting;
}

// ---------- Bluetooth ----------
// Electron has no device picker of its own: it hands the list of devices found to this process, and whatever id
// is passed back gets connected. The page side (page-ble.js) says which device slot each request is for.
const PICK = {
  trainer: /^VANRYSEL/i,
  controller: /^Zwift (Click|Play|Ride|SF2)/i,
};
let scan = null; // the request the page is making: { seq, slot, kind, held, cancel }
let latest = null; // the newest device list and callback from Electron
const seen = new Set(); // device names already logged
let savedFile = null;
let saved = {}; // slot -> id of the device last chosen for it

function loadSaved() {
  try { saved = JSON.parse(fs.readFileSync(savedFile, 'utf8')); } catch { saved = {}; }
}

function choose(deviceId) {
  const { callback } = latest;
  latest = null;
  callback(deviceId);
}

function act() {
  if (!scan || !latest) return;
  for (const d of latest.devices) {
    if (!seen.has(d.deviceId + d.deviceName)) { seen.add(d.deviceId + d.deviceName); log(`bluetooth: found "${d.deviceName}" (${scan.slot})`); }
  }
  if (scan.cancel || noConnect || !PICK[scan.kind]) return choose(''); // an empty id cancels the request
  const taken = new Set(scan.held.map((slot) => saved[slot]).filter(Boolean)); // the other pod, already connected
  const matches = latest.devices.filter((d) => PICK[scan.kind].test(d.deviceName) && !taken.has(d.deviceId));
  const device = matches.find((d) => d.deviceId === saved[scan.slot]) || matches[0];
  if (!device) return; // keep scanning
  if (dryRun) {
    if (!scan.reported) { scan.reported = true; log(`bluetooth: dry run, would connect "${device.deviceName}" as ${scan.slot}`); }
    return;
  }
  log(`bluetooth: connecting "${device.deviceName}" as ${scan.slot}`);
  saved[scan.slot] = device.deviceId;
  try { fs.writeFileSync(savedFile, JSON.stringify(saved)); } catch { /* only a preference */ }
  choose(device.deviceId);
}

const resetScan = () => { scan = null; latest = null; };

ipcMain.on('ble:request', (e, info) => { scan = { ...info, cancel: false }; log(`bluetooth: scanning for ${info.slot}`); act(); });
ipcMain.on('ble:cancel', (e, seq) => { if (scan?.seq === seq) { scan.cancel = true; act(); } });
ipcMain.on('ble:done', (e, seq, result) => { if (scan?.seq === seq) { log(`bluetooth: ${scan.slot} request ended: ${result}`); resetScan(); } });

// Looks for whatever is not connected, one device at a time, for as long as the window is open.
async function connectLoop(win) {
  const wc = win.webContents;
  const pageScript = fs.readFileSync(path.join(__dirname, 'page-ble.js'), 'utf8');
  // A reload can leave a script call unanswered, so every call has a time limit.
  const run = (code, gesture, ms) => Promise.race([wc.executeJavaScript(code, gesture), sleep(ms).then(() => null)]);
  let lastResult = '';
  while (!win.isDestroyed()) {
    await sleep(1000);
    if (win.isDestroyed() || wc.isLoading() || !wc.getURL().startsWith(ORIGIN)) continue;
    try {
      if (!(await run(pageScript, false, 5000))) continue; // the page is not ready yet
      if (noConnect) continue;
      const job = await run('window.__simBle.next()', false, 5000);
      if (!job) continue;
      // `true` runs it as if the user had clicked, which Web Bluetooth requires before it will scan.
      const result = await run(`window.__simBle.attempt(${JSON.stringify(job.slot)}, ${Number(job.ms)})`, true, job.ms + 45000);
      const summary = `${job.slot}: ${result}`;
      if (result && summary !== lastResult) log('bluetooth:', summary);
      lastResult = summary;
    } catch (err) {
      if (!win.isDestroyed()) log('bluetooth: loop error:', err.message);
    }
  }
}

// ---------- window ----------
function setUpSession() {
  const ses = session.defaultSession;
  const ours = (url) => !!url && url.startsWith(ORIGIN);
  // Grant the sim's own page access to its devices without asking. (Electron does not keep Web Bluetooth grants
  // between launches; reconnecting is silent because the app picks the device itself.)
  ses.setDevicePermissionHandler((details) => ours(details.origin));
  if (offlineTest) {
    ses.webRequest.onBeforeRequest({ urls: ['*://maps.googleapis.com/*', `${ORIGIN}/log`] }, (details, done) => done({ cancel: true }));
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1000, minHeight: 650,
    title: 'Cycling Sim', backgroundColor: '#0b0e12',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false, // the ride and the trainer link carry on while another window is in front
    },
  });
  const wc = win.webContents;

  wc.on('select-bluetooth-device', (event, devices, callback) => {
    event.preventDefault();
    latest = { devices, callback };
    act();
  });
  wc.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) resetScan(); });
  wc.on('console-message', (details) => {
    if (details.level === 'error' || details.level === 'warning') log(`page ${details.level}: ${details.message} (${details.sourceId}:${details.lineNumber})`);
  });
  wc.on('did-finish-load', () => log('page: loaded', wc.getURL()));
  wc.on('render-process-gone', (e, details) => log('page: process gone:', details.reason));

  // Links out of the sim open in the normal browser.
  const external = (url) => { if (url.startsWith('https://')) shell.openExternal(url); };
  wc.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
  wc.on('will-navigate', (event) => { if (!event.url.startsWith(ORIGIN)) { event.preventDefault(); external(event.url); } });

  win.loadURL(ORIGIN + '/').catch((err) => log('page: load failed:', err.message));
  connectLoop(win);
  return win;
}

// ---------- app ----------
if (!app.requestSingleInstanceLock()) app.quit();
else {
  let win = null;
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(async () => {
    logFile = path.join(app.getPath('userData'), 'app.log');
    savedFile = path.join(app.getPath('userData'), 'bluetooth-devices.json');
    try { fs.writeFileSync(logFile, ''); } catch { /* logging is optional */ }
    loadSaved();
    log(`app: started${noConnect ? ' --no-connect' : ''}${dryRun ? ' --ble-dry-run' : ''}${offlineTest ? ' --offline-test' : ''}`);
    try { await ensureServer(); } catch (err) {
      log('server:', err.message);
      dialog.showErrorBox('Cycling Sim could not start', err.message);
      return app.quit();
    }
    log(`server: ${server ? 'started by this app' : 'using the one already running'}`);
    setUpSession();
    win = createWindow();
    win.on('closed', () => { win = null; app.quit(); }); // closing the window ends the ride and frees the trainer
    // If a server that was already running goes away, take over.
    setInterval(() => ensureServer().catch((err) => log('server:', err.message)), 5000);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('quit', () => server?.kill());
}
