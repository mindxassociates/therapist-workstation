// Persistence coverage gate (added V3.33 after the bills/statements/credits
// loss): every top-level workspace collection the page keeps in `db.*` must
// have a row in the Go store's workspaceMapping (or be one of the specially
// handled keys: clients, settings). A collection missing from the mapping is
// silently dropped by ReplaceWorkspace and lost on restart — this check
// makes that a build failure instead of a data-loss bug.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
const store = fs.readFileSync(path.join(root, 'internal', 'core', 'store.go'), 'utf8');

// Collections the page lazily initializes as arrays/objects on db.
const pageKeys = new Set();
for (const m of html.matchAll(/db\.([A-Za-z][A-Za-z0-9]*)\s*=\s*db\.\1\s*\|\|\s*(\[\]|\{\})/g)) pageKeys.add(m[1]);
for (const m of html.matchAll(/db\.([A-Za-z][A-Za-z0-9]*)\s*=\s*\[\]/g)) pageKeys.add(m[1]);
// Collections read as arrays in renderers even without a lazy init line.
for (const m of html.matchAll(/\(db\.([A-Za-z][A-Za-z0-9]*)\|\|\[\]\)/g)) pageKeys.add(m[1]);

// Keys handled outside workspaceMapping.
const special = new Set(['clients', 'settings']);

const mapped = new Set();
for (const m of store.matchAll(/\{"([A-Za-z][A-Za-z0-9]*)",\s*"[a-z_]+",/g)) mapped.add(m[1]);

const missing = [...pageKeys].filter(k => !special.has(k) && !mapped.has(k)).sort();
if (missing.length) {
  console.error('PERSISTENCE MAP GAP: page collections with no store mapping (data would be lost on restart):');
  for (const k of missing) console.error('  - db.' + k);
  process.exit(1);
}
console.log('persistence map OK: ' + [...pageKeys].filter(k => !special.has(k)).length + ' page collections, all mapped.');
