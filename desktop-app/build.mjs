// Builds dist/Cycling Sim-darwin-arm64/Cycling Sim.app and signs it for this Mac (ad hoc).
import { packager } from '@electron/packager';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// Where the web app lives, so the .app still finds it after being moved.
writeFileSync(path.join(here, 'sim-root.json'), JSON.stringify({ root: path.dirname(here) }) + '\n');

const bluetooth = 'Cycling Sim uses Bluetooth to connect your power trainer and Zwift shifters.';
const [out] = await packager({
  dir: here,
  out: path.join(here, 'dist'),
  name: 'Cycling Sim',
  platform: 'darwin',
  arch: 'arm64',
  overwrite: true,
  asar: true,
  prune: true,
  appBundleId: 'local.cycling-sim.desktop',
  appCategoryType: 'public.app-category.healthcare-fitness',
  ignore: [/^\/dist($|\/)/, /^\/build\.mjs$/, /^\/README\.md$/],
  extendInfo: {
    NSBluetoothAlwaysUsageDescription: bluetooth,
    NSBluetoothPeripheralUsageDescription: bluetooth,
    NSDesktopFolderUsageDescription: 'Cycling Sim reads the sim from its folder on your Desktop.',
  },
});

const app = path.join(out, 'Cycling Sim.app');
execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
console.log(`Built ${app}`);
