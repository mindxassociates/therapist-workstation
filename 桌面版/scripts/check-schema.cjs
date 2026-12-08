/* Static schema guard: every table written by insert_json (via replace_workspace)
 * must declare updated_at plus every extras column in its CREATE TABLE.
 * Catches the V3.15.2 recent_views bug class without needing a Rust build.
 * Run: node scripts/check-schema.cjs  (exit 1 on mismatch) */
const fs = require('fs');
const path = require('path');
const rs = fs.readFileSync(path.join(__dirname, '..', 'src-tauri', 'src', 'lib.rs'), 'utf8');

const tables = {};
for (const m of rs.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)\(([^;]*?)\)/g)) {
  tables[m[1]] = m[2].split(',').map(x => x.trim().split(/\s+/)[0].replace(/"/g, ''));
}
// clients are inserted separately with fixed extras
const mapping = { clients: ['name', 'dob', 'gender', 'status'] };
const mapMatch = rs.match(/\}\s*for\(key,table,extras\)in\[([\s\S]*?)\]\{if let Some\(a\)=x\[key\]/);
if (!mapMatch) { console.error('FAIL: replace_workspace mapping not found'); process.exit(1); }
for (const m of mapMatch[1].matchAll(/\("(\w+)","(\w+)",vec!\[([^\]]*)\]\)/g)) {
  mapping[m[2]] = [...m[3].matchAll(/"(\w+)"/g)].map(x => x[1]);
}
let bad = 0;
for (const [table, extras] of Object.entries(mapping)) {
  const cols = tables[table];
  if (!cols) { console.error(`FAIL: table ${table} has no CREATE TABLE`); bad++; continue; }
  for (const need of ['id', 'json', 'updated_at', ...extras]) {
    if (!cols.includes(need)) { console.error(`FAIL: table ${table} is missing column ${need} (has: ${cols.join(', ')})`); bad++; }
  }
}
if (bad) { console.error(`SCHEMA CHECK: ${bad} problem(s)`); process.exit(1); }
console.log(`SCHEMA CHECK: OK (${Object.keys(mapping).length} tables verified)`);
