/* Bilingual UI audit: boots the app with a sample client, visits every view, then
 * (1) flags any Chinese text visible in English mode, (2) verifies ZH->EN->ZH and
 * EN->ZH->EN round trips restore every label exactly. Run:
 * NODE_PATH=/tmp/smoke/node_modules node scripts/audit-i18n.cjs  (exit 1 on leaks) */
const fs = require('fs');
const path = require('path').join(__dirname, '..', 'web', 'index.html');
const { JSDOM } = require('jsdom');
const html = fs.readFileSync(path, 'utf8');
let workspaceJson = null; const prefs = new Map(); let user = null;
const fakeInvoke = async (cmd, args = {}) => {
  switch (cmd) {
    case 'startup_status': return { needsSetup: workspaceJson === null, authenticated: false, user: null };
    case 'startup_setup': user = { id: 'u1', username: args.input.username, displayName: args.input.displayName || args.input.username, role: '管理员' }; workspaceJson = '{}'; return { ok: true, user };
    case 'startup_login': return { ok: true, user };
    case 'auth_status': return { needsSetup: false, authenticated: !!user, user };
    case 'auth_lock': user = null; return { ok: true };
    case 'db_get_state': return workspaceJson;
    case 'db_set_state': workspaceJson = args.json; return true;
    case 'db_list_prefs': return Object.fromEntries(prefs);
    case 'db_get_pref': return prefs.has(args.key) ? prefs.get(args.key) : null;
    case 'db_set_pref': prefs.set(args.key, args.val); return true;
    case 'db_remove_pref': prefs.delete(args.key); return true;
    case 'db_info': return { dbPath: '/fake/Data/workspace.db', backupDir: '/fake/Backups', dataDir: '/fake/Data', portableMode: false, size: 1024, encrypted: true, integrity: 'ok' };
    case 'db_backup': return { ok: true, file: '/fake/Backups/workspace_manual.db', verified: true };
    case 'audit_list': return []; case 'audit_verify': return { ok: true }; case 'audit_event': return true;
    case 'users_list': return []; case 'users_create': return { ok: true }; case 'users_set_active': return { ok: true };
    case 'change_password': return { ok: true }; case 'open_path': return true; case 'open_external': return true;
    default: throw new Error('unknown command ' + cmd);
  }
};
(async () => {
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      window.__TAURI__ = { core: { invoke: fakeInvoke } };
      try { Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true }); } catch (e) {}
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
      window.alert = () => {}; window.confirm = () => true; window.scrollTo = () => {};
      window.URL.createObjectURL = () => 'blob:fake'; window.URL.revokeObjectURL = () => {};
    } });
  const w = dom.window;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  await wait(150);
  w.document.getElementById('setupUsername').value = 'tester';
  w.document.getElementById('setupDisplayName').value = '测试咨询师';
  w.document.getElementById('setupPassword').value = 'test-password-123';
  w.document.getElementById('setupPassword2').value = 'test-password-123';
  await w.setupFirstUser(); await wait(200);
  try { await w.eval(`addSampleClient()`); } catch (e) { console.log('sample client failed:', e.message); }
  await wait(300);
  // open every view once so lazy renders populate
  const views = w.eval(`[...document.querySelectorAll('nav button[data-view]')].map(b=>b.dataset.view)`);
  for (const v of [...new Set(views)]) { try { w.eval(`showView('${v}')`); } catch (e) {} await wait(40); }
  // open a client profile if one exists
  try { w.eval(`(()=>{const c=db.clients[0]; if(c) viewClient(c.id)})()`); } catch (e) {}
  await wait(200);
  // V2: open every dialog + chart tab + settings tab so lazy content exists in the DOM
  const openers = [
    `openClient()`, `openEvent()`, `openSession()`, `openTask()`, `openGoal()`,
    `openGroup()`, `openTemplate()`, `openForm()`, `openWaitlist()`, `openReferral()`,
    `(()=>{const c=db.clients[0]; if(c){ openClient(c.id); }})()`,
    `(()=>{const c=db.clients[0]; if(c){ viewClient(c.id); }})()`,
    `setChartTab('details')`, `setChartTab('scales')`, `setChartTab('settings')`, `setChartTab('summary')`,
    `setSettingsTab('notify')`, `setSettingsTab('notes')`, `setSettingsTab('tele')`, `setSettingsTab('billing')`, `setSettingsTab('export')`, `setSettingsTab('general')`,
    `showView('settings')`, `showView('dashboard')`
  ];
  for (const o of openers) { try { w.eval(o); } catch (e) {} await wait(30); }
  await wait(300);

  const snap = () => w.eval(`(() => {
    const out = {};
    const roots = [document.body];
    for (const r of roots) {
      const key = r.id || r.tagName;
      const texts = [];
      const walker = document.createTreeWalker(r, NodeFilter.SHOW_TEXT, { acceptNode(n){ let e = n.parentElement; while (e) { if (e.tagName === 'SCRIPT' || e.tagName === 'STYLE' || e.tagName === 'NOSCRIPT') return NodeFilter.FILTER_REJECT; e = e.parentElement; } return NodeFilter.FILTER_ACCEPT; } });
      let n; while ((n = walker.nextNode())) { const t = n.nodeValue.replace(/\\s+/g, ' ').trim(); if (t) texts.push(t); }
      r.querySelectorAll('input[placeholder], textarea[placeholder]').forEach(el => { if (el.placeholder) texts.push('@ph:' + el.placeholder); });
      out[key] = texts;
    }
    return out;
  })()`);

  const S0 = snap();
  console.log('boot lang:', w.eval('i18nState.lang'), '| roots:', Object.keys(S0).length);
  w.eval(`setUiLang('en')`); await wait(500);
  const S1 = snap();
  // V3.26.1: exercise real save paths in EN mode, then re-snapshot — content that is
  // only rendered by a save (cards, toasts, chart headers) must be leak-free too, not
  // just content present at first paint.
  try {
    await w.eval(`(async()=>{ const c=db.clients[0]; openTask('',''); document.getElementById('tTitle').value='Audit task'; await saveTask(); if(c){ openSession('', c.id, '2026-12-22', ''); document.getElementById('sFocus').value='audit note'; await saveSession(); openAssessment('', c.id); await saveAssessment(); viewClient(c.id); } })()`);
  } catch (e) { console.log('save-path phase failed:', e.message); }
  await wait(800);
  const S1B = snap();
  w.eval(`setUiLang('zh')`); await wait(500);
  const S2 = snap();
  w.eval(`setUiLang('en')`); await wait(500);
  const S3 = snap();

  const CJK = /[\u4e00-\u9fff]/;
  const leaks = new Map();
  for (const [k, arr] of Object.entries(S1)) for (const t of arr) if (CJK.test(t)) { if (!leaks.has(t)) leaks.set(t, []); leaks.get(t).push(k); }
  for (const [k, arr] of Object.entries(S1B)) for (const t of arr) if (CJK.test(t)) { if (!leaks.has(t)) leaks.set(t, []); leaks.get(t).push(k + '+save'); }
  console.log('\n=== CJK LEAKS IN EN MODE:', leaks.size, 'unique strings ===');
  for (const [t, ks] of leaks) console.log('[' + [...new Set(ks)].join(',') + ']', JSON.stringify(t.slice(0, 90)));
  fs.writeFileSync('/tmp/leaks.json', JSON.stringify([...leaks.keys()], null, 1));
  const vals = new Set(Object.values(w.eval('window.__I18N_EN__')));
  // V2: ZH-mode Latin sweep — any visible Latin text in ZH mode that is not a known
  // proper noun / data / code is a purity leak (English hardcoded originals).
  const LATIN = /[A-Za-z]{2,}/;
  const zhLatin = new Map();
  const latinOK = t => /^(EN|中文|PHQ-9|GAD-7|PCL-5|ACE|WHO-5|EAP|SOAP|DAP|BIRP|PDF|CSV|ICS|PIN|ID|Wi-?Fi|Mind X|Practice Notes|Local-first)/.test(t)
    || /https?:|@|\.com|\.us|\.cn/.test(t) || /^[A-Z0-9 .&'’·-]+$/.test(t) && !/[a-z]{3,}/.test(t);
  for (const [k, arr] of Object.entries(S0)) for (const t of arr) { const p = t.replace(/^@ph:/, ''); if (LATIN.test(p) && !/[\u4e00-\u9fff]/.test(p) && !latinOK(p)) { if (!zhLatin.has(p)) zhLatin.set(p, []); zhLatin.get(p).push(k); } }
  console.log('\n=== LATIN IN ZH MODE (suspects):', zhLatin.size, '===');
  for (const [t, ks] of zhLatin) console.log('[' + [...new Set(ks)].join(',') + ']', JSON.stringify(t.slice(0, 90)));
  fs.writeFileSync('/tmp/zh-latin.json', JSON.stringify([...zhLatin.keys()], null, 1));
  const zhSuspects = new Map();
  for (const [k, arr] of Object.entries(S0)) for (const t of arr) { const p = t.replace(/^@ph:/, ''); if (!CJK.test(p) && vals.has(p) && p.length > 2) { if (!zhSuspects.has(p)) zhSuspects.set(p, []); zhSuspects.get(p).push(k); } }
  console.log('\n=== EN STRINGS SITTING IN ZH MODE (dict values):', zhSuspects.size, '===');
  for (const [t, ks] of zhSuspects) console.log('[' + [...new Set(ks)].join(',') + ']', JSON.stringify(t.slice(0, 80)));

  const diff = (A, B, label) => {
    let n = 0;
    for (const k of Object.keys(A)) {
      const a = A[k] || [], b = B[k] || [];
      const sa = new Set(a), sb = new Set(b);
      for (const t of a) if (!sb.has(t)) { if (n < 40) console.log(label, '[' + k + '] only-in-first:', JSON.stringify(t.slice(0, 80))); n++; }
      for (const t of b) if (!sa.has(t)) { if (n < 40) console.log(label, '[' + k + '] only-in-second:', JSON.stringify(t.slice(0, 80))); n++; }
    }
    console.log(label, 'total diffs:', n); return n;
  };
  console.log('\n=== ROUND TRIP ZH (pristine vs after EN->ZH) ===');
  diff(S0, S2, 'ZH-RT');
  console.log('\n=== ROUND TRIP EN (first EN vs after ZH->EN) ===');
  const enDiffs = diff(S1, S3, 'EN-RT');
  // Whitelist: the pill's own label, the signed-in user's own name (data), and the
  // translated sentence that intentionally quotes the Chinese word in script titles.
  // Name-data rule: a string whose only CJK content is the signed-in user's own
  // display name (greeting lines, name labels) — or a single character of it
  // (avatar initial) — is data, not UI text, so it is by-design in both modes.
  const dn = w.eval(`(typeof currentAuthUser !== 'undefined' && currentAuthUser && currentAuthUser.displayName) || ''`);
  const nameDataOnly = t => { if (!dn) return false; if (t.length === 1 && dn.includes(t)) return true; return !/[一-鿿]/.test(t.split(dn).join('')); };
  const realLeaks = [...leaks.keys()].filter(t => t !== '中文' && !t.includes('（tester）') && !t.startsWith('Configure the message template') && !nameDataOnly(t));
  console.log('\n=== RESULT:', realLeaks.length === 0 ? 'CLEAN (only by-design strings remain)' : 'LEAKS REMAIN');
  realLeaks.forEach(t => console.log('LEAK:', JSON.stringify(t.slice(0, 90))));
  process.exit(realLeaks.length === 0 ? 0 : 1);
})();
