/* Version consistency guard: wails.json productVersion, the AppVersion
 * constant in main.go and the README title must all agree.
 * Run: node scripts/check-version.cjs  (exit 1 on mismatch) */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');

const wails = JSON.parse(fs.readFileSync(path.join(root, 'wails.json'), 'utf8'));
const fromWails = wails.info && wails.info.productVersion;

const main = fs.readFileSync(path.join(root, 'main.go'), 'utf8');
const mMain = main.match(/const AppVersion = "([0-9]+\.[0-9]+\.[0-9]+)"/);
const fromMain = mMain && mMain[1];

const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const mReadme = readme.match(/Desktop V([0-9]+\.[0-9]+\.[0-9]+)/);
const fromReadme = mReadme && mReadme[1];

if (!fromWails || fromWails !== fromMain || fromWails !== fromReadme) {
  console.error(`VERSION MISMATCH: wails.json=${fromWails} main.go=${fromMain} README=${fromReadme}`);
  process.exit(1);
}
console.log(`[OK] Version ${fromWails}`);
