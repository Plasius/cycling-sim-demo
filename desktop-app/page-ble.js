// Run inside the sim's page by the app (the web app's files are not changed). It uses the devices the page
// exposes as window.sim.devices, and evaluates to true once it is in place.
(() => {
  if (window.__simBle) return true;
  if (!window.sim?.devices || !window.simShell || !navigator.bluetooth) return false;
  const { trainer, pods } = window.sim.devices;
  const devices = { trainer, pod1: pods[0], pod2: pods[1] };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let calling = null; // the slot whose connect() is on the call stack
  let scan = null; // the device request under way: { seq, slot, done }
  let seq = 0;

  // Tell the app what each device request is for. Only one scan can run at a time, so a new one ends the old.
  const request = navigator.bluetooth.requestDevice.bind(navigator.bluetooth);
  navigator.bluetooth.requestDevice = (options) => {
    const controller = options.filters?.some((f) => f.manufacturerData || f.namePrefix === 'Zwift Click');
    const kind = controller ? 'controller' : options.optionalServices?.includes(0x1826) ? 'trainer' : 'unknown';
    const slot = kind === 'controller' ? calling || 'pod1' : kind;
    const start = () => {
      const mine = { seq: ++seq, slot };
      const held = Object.keys(devices).filter((s) => s !== slot && devices[s].connected);
      window.simShell.request({ seq: mine.seq, slot, kind, held });
      const found = request(options);
      const end = (result) => { window.simShell.done(mine.seq, result); if (scan === mine) scan = null; };
      mine.done = found.then(() => end('device chosen'), (err) => end(`${err.name}: ${err.message}`));
      scan = mine;
      return found;
    };
    if (!scan) return start();
    window.simShell.cancel(scan.seq);
    return Promise.race([scan.done, sleep(1000)]).then(start);
  };

  // One connect at a time per slot, whether the app or a button in the page asked for it.
  const inflight = {};
  for (const [slot, device] of Object.entries(devices)) {
    const connect = device.connect.bind(device);
    device.connect = () => {
      if (inflight[slot]) return inflight[slot];
      let result;
      calling = slot;
      try { result = connect(); } finally { calling = null; }
      const mine = result.finally(() => { if (inflight[slot] === mine) delete inflight[slot]; });
      inflight[slot] = mine;
      return mine;
    };
  }

  const lastUp = {};
  let previous = null;
  const order = Object.keys(devices);
  const missing = (slot) => !devices[slot].connected
    // The second pod is only needed when the first one is the right pod: the left pod passes on both buttons.
    && (slot !== 'pod2' || (pods[0].connected && pods[0].side === 'right'));
  setInterval(() => order.forEach((s) => { if (devices[s].connected) lastUp[s] = performance.now(); }), 1000);

  window.__simBle = {
    // The next device to look for, taking turns, and for how long.
    next() {
      // A device that has just dropped is left to the page's own reconnecting for a while.
      const wanted = order.filter((s) => missing(s) && !(lastUp[s] && performance.now() - lastUp[s] < 20000));
      if (!wanted.length) return null;
      const from = order.indexOf(previous);
      const slot = order.map((_, i) => order[(from + 1 + i) % order.length]).find((s) => wanted.includes(s));
      previous = slot;
      return { slot, ms: wanted.length > 1 ? 12000 : 30000 };
    },
    // Scans for one device for up to `ms`, then connects it. Resolves with a word on how it went.
    async attempt(slot, ms) {
      let result = null;
      devices[slot].connect().then(() => { result = 'connected'; }, (err) => { result = `${err.name}: ${err.message}`; });
      const began = performance.now();
      while (result === null) {
        await sleep(250);
        const waited = performance.now() - began;
        if (scan?.slot === slot && waited > ms) window.simShell.cancel(scan.seq);
        if (waited > ms + 30000) { delete inflight[slot]; return 'gave up waiting'; }
      }
      return result;
    },
  };
  return true;
})();
