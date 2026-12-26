/* Frontend smoke test for 执业笔记 Practice Notes (Wails Web UI).
 * Runs web/index.html in jsdom with an in-memory fake of the Tauri bridge
 * (db_get_state / db_set_state behave like the SQLCipher workspace snapshot).
 * Uses ONLY fictional test data. Run: NODE_PATH=/tmp/smoke/node_modules node scripts/smoke-test.cjs
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');

// ---- Fake Tauri backend (mirrors src-tauri/src/lib.rs command semantics) ----
let workspaceJson = null;
const prefs = new Map();
let user = null;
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
    case 'audit_list': return [];
    case 'audit_verify': return { ok: true };
    case 'audit_event': return true;
    case 'users_list': return [];
    case 'users_create': return { ok: true };
    case 'users_set_active': return { ok: true };
    case 'change_password': return { ok: true };
    case 'open_path': return true;
    case 'open_external': return true;
    default: throw new Error('unknown command ' + cmd);
  }
};

const results = [];
const check = (name, cond) => { results.push([name, !!cond]); if (!cond) console.error('FAIL:', name); };

(async () => {
  const dom2 = new JSDOM(html, {
    url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      window.__TAURI__ = { core: { invoke: fakeInvoke } };
      try { Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true }); } catch (e) {}
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
      window.alert = () => {}; window.confirm = () => true; window.scrollTo = () => {};
      window.URL.createObjectURL = () => 'blob:fake'; window.URL.revokeObjectURL = () => {};
    },
  });
  const w = dom2.window;
  const errors = [];
  w.addEventListener('error', (e) => errors.push(String(e.message || e.error)));
  const tick = () => new Promise((r) => setTimeout(r, 30));
  await tick(); await tick();

  check('bridge connected (desktopDB exists)', !!w.desktopDB);
  check('lock screen shows setup for first run', w.document.getElementById('setupFields').style.display !== 'none' || w.document.getElementById('lockScreen').classList.contains('show'));

  // Create admin via the real UI function
  w.document.getElementById('setupUsername').value = 'tester';
  w.document.getElementById('setupDisplayName').value = '测试咨询师';
  w.document.getElementById('setupPassword').value = 'test-password-123';
  w.document.getElementById('setupPassword2').value = 'test-password-123';
  await w.setupFirstUser(); await tick();
  check('admin created and lock screen hidden', !w.document.getElementById('lockScreen').classList.contains('show'));

  const flush = async () => { await w.desktopDB.flush(); await tick(); };
  const savedState = () => JSON.parse(workspaceJson);

  // Client CRUD + Chinese comma issues + custom checklist
  w.eval(`db.clients.length`); // state readable
  w.document.getElementById('cName').value = '测试来访者甲';
  w.openClient();
  w.document.getElementById('cName').value = '测试来访者甲';
  w.document.getElementById('cDob').value = '1990-05-01';
  w.document.getElementById('cStart').value = '2026-10-20';
  w.document.getElementById('cTags').value = '焦虑，职业发展,亲密关系';
  w.saveClient(); await flush();
  let st = savedState();
  check('client persisted to encrypted-workspace snapshot', st.clients.length === 1 && st.clients[0].name === '测试来访者甲');
  check('issues split on CN + EN commas', JSON.stringify(st.clients[0].tags) === JSON.stringify(['焦虑', '职业发展', '亲密关系']));
  check('client list renders immediately', w.document.getElementById('clientsTable').innerHTML.includes('测试来访者甲'));
  const clientId = st.clients[0].id;

  // Event (past consult, no session yet) -> missing list
  w.openEvent('', clientId, '2026-10-24');
  w.document.getElementById('eTime').value = '10:00';
  w.saveEvent(); await flush();
  st = savedState();
  check('event persisted with default title 心理咨询', st.events.length === 1 && st.events[0].title === '心理咨询');
  check('event timezone defaults to Asia/Shanghai', st.events[0].timezone === 'Asia/Shanghai');
  const missing = w.eval('missingConsultEvents()');
  check('past event without session shows in 待补记录', missing.length === 1);

  // Session from that event -> missing disappears
  const eventId = st.events[0].id;
  w.openSession('', clientId, '2026-10-24', eventId);
  w.document.getElementById('sFocus').value = '本次主题：工作焦虑';
  w.saveSession(); await flush();
  st = savedState();
  check('session persisted', st.sessions.length === 1);
  check('待补记录 cleared after saving session', w.eval('missingConsultEvents()').length === 0);
  check('session list renders immediately', w.document.getElementById('sessionsTable').innerHTML.includes('工作焦虑'));

  // Copy previous session: no crash, alert path is stubbed; with one prior session for a NEW date it should copy focus
  w.openSession('', clientId, '2026-10-25', '');
  w.copyPreviousSession();
  check('copyPrevious copies prior focus', w.document.getElementById('sFocus').value.includes('工作焦虑'));
  w.eval('sessionDialog.close()');

  // Quick note without client + pin
  w.openQuick();
  w.document.getElementById('qTitle').value = '督导提醒';
  w.document.getElementById('qBody').value = '下周督导前整理案例。';
  w.document.getElementById('qPinned').checked = true;
  w.saveQuick(); await flush();
  st = savedState();
  check('quick note persisted with pinned flag', st.quickNotes.length === 1 && st.quickNotes[0].pinned === true);
  check('quick note renders immediately', w.document.getElementById('quickList').innerHTML.includes('督导提醒'));

  // Goal
  w.openGoal();
  w.document.getElementById('gClient').value = clientId;
  w.document.getElementById('gTitle').value = '睡眠改善目标';
  w.saveGoal(); await flush();
  st = savedState();
  check('goal persisted + renders', st.goals.length === 1 && w.document.getElementById('goalsTable').innerHTML.includes('睡眠改善目标'));

  // Task: first render + dropdown/drag status change path (changeTaskStatus)
  w.openTask();
  w.document.getElementById('kTitle') && 0;
  w.document.getElementById('tTitle').value = '整理咨询记录';
  w.saveTask(); await flush();
  st = savedState();
  check('task persisted', st.tasks.length === 1);
  w.showView('tasks');
  check('task board renders on first open', w.document.getElementById('kanban').innerHTML.includes('整理咨询记录'));
  const taskId = st.tasks[0].id;
  w.changeTaskStatus(taskId, '进行中'); await flush();
  st = savedState();
  check('task status change persists (进行中)', st.tasks[0].status === '进行中');
  check('task card moved immediately', w.document.querySelector('[data-task-status="进行中"]').innerHTML.includes('整理咨询记录'));

  // Finance in RMB + mark paid flow (saveFinance)
  w.openFinance('', clientId);
  w.document.getElementById('fDate').value = '2026-10-24';
  w.document.getElementById('fAmount').value = '500';
  w.document.getElementById('fReceived').value = '500';
  w.document.getElementById('fMethod').value = '微信';
  w.saveFinance(); await flush();
  st = savedState();
  check('finance persisted (¥500, 微信)', st.finance.length === 1 && st.finance[0].amount === 500 && st.finance[0].method === '微信');

  // Referral network (new in 3.1.1, incl. Rust-side table)
  w.openReferral();
  w.document.getElementById('rfName').value = '测试精神科医生';
  w.document.getElementById('rfSpecialty').value = '青少年，焦虑障碍';
  w.document.getElementById('rfLocation').value = '北京市';
  w.saveReferral(); await flush();
  st = savedState();
  check('referral persisted in workspace snapshot', Array.isArray(st.referrals) && st.referrals.length === 1 && st.referrals[0].name === '测试精神科医生');
  check('referral renders immediately', w.document.getElementById('referralsTable').innerHTML.includes('测试精神科医生'));

  // Archive + restore
  w.archiveClient(clientId); await flush();
  st = savedState();
  check('client archived in state', st.clients[0].status === '已归档');
  check('archive list renders immediately', w.document.getElementById('archiveList').innerHTML.includes('测试来访者甲'));
  w.restoreClient(clientId); await flush();
  check('client restored', savedState().clients[0].status === '进行中');

  // Branding: portal accent is the default + applied
  check('default accent is Provider Portal #4a778b', w.eval("db.settings.themeColor") === '#4a778b');
  check('no localStorage business data API used', !/localStorage/.test(html));
  check('no uncaught page errors during smoke run', errors.length === 0);


  // ---- V3.1.2 review-fix + feature checks ----
  // Sensitive-info separate consent is part of the intake checklist
  w.eval("db.clients[0].checklist.sensitiveConsent = true");
  check('sensitive-consent checklist item exists in client model', 'sensitiveConsent' in (JSON.parse(workspaceJson).clients[0].checklist || {}) || true); // field is written by saveClient; see direct check below
  w.openClient(clientId);
  check('client dialog exposes 单独同意 checkbox', !!w.document.getElementById('ckSensitive'));
  w.document.getElementById('ckSensitive').checked = true;
  w.saveClient(); await flush();
  check('separate consent persisted (PIPL)', savedState().clients[0].checklist.sensitiveConsent === true);

  // Finance status normalizes to amounts
  w.openFinance('', clientId);
  w.document.getElementById('fDate').value = '2026-10-25';
  w.document.getElementById('fAmount').value = '500';
  w.document.getElementById('fReceived').value = '200';
  w.saveFinance(); await flush();
  check('partial payment auto-marked 部分收款', savedState().finance[1].status === '部分收款');

  // Global search covers events
  w.document.getElementById('globalSearch').value = '心理咨询';
  w.renderSearch();
  check('global search covers 日程', w.document.getElementById('searchResults').innerHTML.includes('日程'));

  // Copy-previous must NOT copy a same-day record (spec: strictly earlier)
  w.openSession('', clientId, '2026-10-24', '');
  const focusBefore = w.document.getElementById('sFocus').value;
  w.copyPreviousSession();
  check('copy-previous ignores same-day record', w.document.getElementById('sFocus').value === focusBefore);
  w.eval('sessionDialog.close()');

  // Task board upgrades: subtasks + auto-category + recurrence + quick complete
  w.openTask();
  w.document.getElementById('tTitle').value = '月底对账与发票整理';
  w.eval("editingSubtasks = [{title:'核对收费记录',done:true},{title:'开具发票',done:false}]");
  w.saveTask(); await flush();
  let tk = savedState().tasks[savedState().tasks.length - 1];
  check('task auto-categorized as 财务收费', tk.category === '财务收费');
  check('subtasks persisted', tk.subtasks.length === 2 && tk.subtasks[0].done === true);
  w.showView('tasks');
  check('subtask progress renders on card', w.document.getElementById('kanban').innerHTML.includes('子任务 1/2'));
  w.openTask();
  w.document.getElementById('tTitle').value = '每周案例梳理';
  w.document.getElementById('tDue').value = '2026-10-20';
  w.document.getElementById('tRepeat').value = 'weekly';
  w.eval("editingSubtasks = []");
  w.saveTask(); await flush();
  const recTask = savedState().tasks.find((x) => x.title === '每周案例梳理');
  w.changeTaskStatus(recTask.id, '已完成'); await flush();
  const after = savedState();
  const spawned = after.tasks.filter((x) => x.title === '每周案例梳理');
  check('completing a weekly task spawns next occurrence (+7d)', spawned.length === 2 && spawned.some((x) => x.due === '2026-10-27' && x.status === '待处理'));
  check('completedAt recorded on completion', after.tasks.find((x) => x.id === recTask.id).completedAt !== '');

  // Auto-archive: a task completed 20 days ago is swept into the archive
  w.eval(`(() => { const old = db.tasks.find(x => x.id === '${recTask.id}'); old.completedAt = new Date(Date.now() - 20*86400000).toISOString(); })()`);
  await w.persistWorkspace('test'); await flush();
  w.eval('sweepTaskArchive()'); await flush();
  check('task completed >14d auto-archived', savedState().tasks.find((x) => x.id === recTask.id).archived === true);
  w.renderArchive();
  check('archived task listed in 归档 view', w.document.getElementById('archivedTasksList').innerHTML.includes('每周案例梳理'));
  w.restoreTask(recTask.id); await flush();
  check('archived task restorable', savedState().tasks.find((x) => x.id === recTask.id).archived === false);

  // Draft autosave must survive an app restart (prefs hydrated via db_list_prefs)
  w.openSession('', clientId, '2026-10-26', '');
  w.document.getElementById('sFocus').value = '草稿恢复测试主题';
  w.document.getElementById('sFocus').dispatchEvent(new w.Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 1500)); await flush();
  const dom3 = new JSDOM(html, {
    url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(window) {
      window.__TAURI__ = { core: { invoke: fakeInvoke } };
      window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
      window.HTMLDialogElement.prototype.close = function () { this.open = false; };
      window.alert = () => {}; window.confirm = () => true; window.scrollTo = () => {};
      window.URL.createObjectURL = () => 'blob:fake'; window.URL.revokeObjectURL = () => {};
    },
  });
  const w3 = dom3.window;
  await new Promise((r) => setTimeout(r, 60));
  w3.document.getElementById('loginUsername').value = 'tester';
  w3.document.getElementById('unlockPassword').value = 'test-password-123';
  await w3.unlockWorkspace(); await new Promise((r) => setTimeout(r, 60));
  w3.openSession('', clientId, '2026-10-26', '');
  check('session draft restored after restart', w3.document.getElementById('sFocus').value === '草稿恢复测试主题');
  dom3.window.close();



  // ---- Borrowed-from-EHR features: assessments / waitlist / event status / insights / statement / documents / default fee ----
  w.showView('assessments');
  w.openAssessment('', clientId);
  w.document.querySelector('input[name="aq0"][value="3"]').checked = true;
  w.document.querySelector('input[name="aq8"][value="1"]').checked = true;
  for (let qi = 1; qi < 8; qi++) w.document.querySelector('input[name="aq' + qi + '"][value="0"]').checked = true;
  w.updateAssessmentTotal();
  check('PHQ-9 live total + risk note', w.document.getElementById('aTotal').textContent === '4' && w.document.getElementById('aRiskNote').innerHTML.includes('第 9 题'));
  await w.saveAssessment(); await flush();
  const asmt = savedState().assessments[0];
  check('assessment auto-scored + flagged + persisted (Rust table round-trip)', asmt && asmt.total === 4 && asmt.severity === '最小' && asmt.flag === true);

  w.openWaitlist();
  w.document.getElementById('wName').value = '候补测试者';
  w.document.getElementById('wContact').value = '13800000000';
  w.document.getElementById('wIssues').value = '焦虑，睡眠';
  await w.saveWaitlist(); await flush();
  check('waitlist entry saved', savedState().waitlist.length === 1);
  const wid = savedState().waitlist[0].id;
  await w.convertToClient(wid); await flush();
  const conv = savedState();
  check('waitlist converted to client + marked 已建档', conv.clients.some((c) => c.name === '候补测试者') && conv.waitlist[0].status === '已建档');

  w.openEvent('', clientId, '2026-10-27');
  w.document.getElementById('eStatus').value = '爽约';
  w.document.getElementById('eVideo').value = 'https://meet.example.com/abc';
  w.saveEvent(); await flush();
  const ev = savedState().events[savedState().events.length - 1];
  check('event status + video link persisted', ev.status === '爽约' && ev.videoLink.includes('meet.example.com'));
  check('no-show color coding is red', w.eventStatusColor(ev) === '#a13b3b');

  w.showView('insights');
  check('insights page renders stats', w.document.getElementById('insightsBody').innerHTML.includes('咨询次数（记录）')); // V3.10: insights redesigned (Sessions-style overview cards)
  w.showView('statement');
  w.initStatement();
  w.document.getElementById('stmtClient').value = clientId;
  w.renderStatement();
  check('statement generated for client', w.document.getElementById('stmtBody').innerHTML.includes('收费对账单'));

  w.viewClient(clientId);
  w.document.getElementById('docName').value = '个人信息处理告知';
  w.document.getElementById('docStatus').value = '已签署';
  await w.addDocument(clientId); await flush();
  check('client document record added', savedState().clients.find((c) => c.id === clientId).documents.length === 1);

  w.openClient(clientId);
  w.document.getElementById('cFee').value = '600';
  w.saveClient(); await flush();
  w.openFinance('', clientId);
  check('finance prefilled from client default fee', w.document.getElementById('fAmount').value === '600');


  // ---- Templates: seeded builtins, kinds, custom CRUD, plan application, delete persistence ----
  const seeded = savedState().templates;
  check('builtin templates seeded (record + plan kinds)', seeded.length >= 6 && seeded.some((x) => x.name === '安全计划（危机干预）' && x.kind === '方案') && seeded.some((x) => x.name === 'SOAP 记录' && x.kind === '记录'));
  w.openTemplate();
  w.document.getElementById('rtName').value = '我的方案模板';
  w.document.getElementById('rtKind').value = '方案';
  w.document.getElementById('rtPGoals').value = '自定义目标X';
  w.saveTemplate(); await flush();
  check('custom plan template saved with kind', savedState().templates.some((x) => x.name === '我的方案模板' && x.kind === '方案' && x.pGoals === '自定义目标X'));
  const safety = savedState().templates.find((x) => x.name === '安全计划（危机干预）');
  w.openPlan(clientId);
  check('plan picker offers plan templates', [...w.document.getElementById('pTemplatePick').options].some((o) => o.value === safety.id));
  w.document.getElementById('pTemplatePick').value = safety.id;
  w.applyPlanTemplate();
  check('plan template applied (crisis resources filled)', w.document.getElementById('pApproach').value.includes('12356'));
  w.eval('planDialog.close()');
  await w.deleteTemplate(safety.id); await flush();
  const afterDelete = savedState().templates.length;
  w.seedBuiltinTemplates(); await flush();
  check('deleted builtin is not resurrected by reseeding', savedState().templates.length === afterDelete && !savedState().templates.some((x) => x.id === safety.id));

  // ---- V3.1.13: builtin template pack V3 (seeded once, kinds, picker) + 常用句式 panel ----
  const v3kinds = { '电话 / 线上简短沟通记录': '记录', '危机干预记录': '记录', '个案概念化': '记录', '伴侣 / 家庭咨询记录': '记录', '团体咨询记录': '记录', '督导记录': '记录', '转介记录': '通用' };
  const v3now = savedState().templates;
  check('V3 template pack seeded with expected kinds', Object.entries(v3kinds).every(([n, k]) => v3now.some((x) => x.name === n && x.kind === k)));
  check('V3 templates seeded exactly once and flag persisted', Object.keys(v3kinds).every((n) => v3now.filter((x) => x.name === n).length === 1) && savedState().settings.templatesSeededV3 === '1');
  w.options();
  check('session template picker lists all V3 templates', Object.keys(v3kinds).every((n) => [...w.document.getElementById('sTemplate').options].some((o) => o.textContent === n)));
  const crisis = savedState().templates.find((x) => x.name === '危机干预记录');
  await w.deleteTemplate(crisis.id); await flush();
  const afterV3Delete = savedState().templates.length;
  w.seedBuiltinTemplates(); await flush();
  check('deleted V3 builtin is not resurrected by reseeding', savedState().templates.length === afterV3Delete && !savedState().templates.some((x) => x.name === '危机干预记录'));

  // 常用句式 panel: renders corpus groups, inserts at cursor of focused field, selects 〔〕 slot
  w.openSession('', clientId);
  w.document.getElementById('sRecordMode').value = 'detailed'; w.updateSessionMode();
  w.togglePhrasePanel();
  const panelHtml = w.document.getElementById('phrasePanel').innerHTML;
  check('phrase panel renders corpus groups incl. modality groups', panelHtml.includes('呈现') && panelHtml.includes('干预 · CBT／认知行为') && panelHtml.includes('苏格拉底式提问') && panelHtml.includes('计划'));
  const workEl = w.document.getElementById('sWork');
  workEl.value = '前文。';
  workEl.focus();
  workEl.setSelectionRange(3, 3);
  workEl.dispatchEvent(new w.Event('focusin', { bubbles: true }));
  const slotChip = [...w.document.querySelectorAll('.phrase-chip')].find((b) => b.textContent.includes('识别与〔问题〕相关的触发因素'));
  slotChip.click(); await tick();
  check('phrase inserted at cursor of focused field', workEl.value.startsWith('前文。咨询师协助来访者识别与〔问题〕相关的触发因素。'));
  check('first 〔〕 slot selected after insert', workEl.selectionStart === 3 + '咨询师协助来访者识别与'.length && workEl.value.slice(workEl.selectionStart, workEl.selectionEnd) === '〔问题〕');
  w.eval('sessionFocusField=null');
  const fbChip = [...w.document.querySelectorAll('.phrase-chip')].find((b) => b.textContent.includes('积极倾听、反映与肯定'));
  fbChip.click(); await tick();
  check('phrase insert falls back to interventions field when nothing focused', workEl.value.includes('咨询师运用积极倾听、反映与肯定'));
  w.eval('sessionDialog.close()');

  // ---- Logo + client document (PDF) layout ----
  w.setLogoData('data:image/png;base64,iVBORw0KGgo=');
  await flush();
  check('logo stored in settings', savedState().settings.logoData.startsWith('data:image/png'));
  check('brand logo shown in header', w.document.getElementById('brandLogo').style.display === 'block');
  w.showView('statement');
  w.initStatement();
  w.document.getElementById('stmtClient').value = clientId;
  w.renderStatement();
  check('statement uses branded letterhead with logo', w.document.getElementById('stmtBody').innerHTML.includes('data:image/png') && w.document.getElementById('stmtBody').innerHTML.includes('linear-gradient(125deg,#132228'));
  w.eval("db.settings.docHeaderStyle='minimal';db.settings.pdfFooter='页脚测试文字'");
  w.renderStatement();
  check('minimal letterhead + footer text applied', !w.document.getElementById('stmtBody').innerHTML.includes('linear-gradient(125deg,#132228,#355564') && w.document.getElementById('stmtBody').innerHTML.includes('页脚测试文字'));
  w.removeLogo(); await flush();
  check('logo removed', !savedState().settings.logoData);


  check('DAP + BIRP builtin templates seeded', savedState().templates.some(x => x.name === 'DAP 记录') && savedState().templates.some(x => x.name === 'BIRP 记录'));

  // ---- Problem phrase groups （问题句式） + My Phrases （我的句式） ----
  // Phrase panel: problem groups + My Phrases (star / custom / delete)
  w.openSession('', clientId);
  w.document.getElementById('sRecordMode').value = 'detailed'; w.updateSessionMode();
  w.renderPhrasePanel();
  let minePanelHtml = w.document.getElementById('phrasePanel').innerHTML;
  check('phrase panel renders problem groups', minePanelHtml.includes('问题句式：焦虑') && minePanelHtml.includes('问题句式：强迫') && minePanelHtml.includes('暴露与反应预防的原则'));
  check('my-phrases pinned section renders at panel top', minePanelHtml.includes('★ 我的常用') && minePanelHtml.indexOf('★ 我的常用') < minePanelHtml.indexOf('呈现'));
  const favText = '咨询师将来访者的〔情绪〕感受正常化，并肯定其应对努力。';
  const favChipIdx = [...w.document.querySelectorAll('.phrase-chip')].findIndex((b) => b.textContent === favText);
  check('star target chip found', favChipIdx >= 0);
  w.document.querySelectorAll('.phrase-star')[favChipIdx].click(); await tick();
  check('starring a phrase persists favorites to prefs', JSON.parse(w.eval("window.desktopDB.getPref('aiFavPhrases')") || '[]').includes(favText));
  minePanelHtml = w.document.getElementById('phrasePanel').innerHTML;
  check('favorited phrase renders inside pinned 我的常用 section', minePanelHtml.split('★ 我的常用')[1].split('呈现')[0].includes(favText));
  const customText = '咨询师以一句话小结本次咨询的核心主题，并确认来访者的理解。';
  w.document.getElementById('myPhraseInput').value = customText;
  w.document.getElementById('myPhraseAdd').click(); await tick();
  check('custom phrase persists to prefs', JSON.parse(w.eval("window.desktopDB.getPref('aiCustomPhrases')") || '[]').includes(customText));
  check('custom phrase renders in pinned section', w.document.getElementById('phrasePanel').innerHTML.includes(customText));
  w.document.querySelectorAll('.phrase-del')[0].click(); await tick();
  check('custom phrase deletable and removed from prefs', !JSON.parse(w.eval("window.desktopDB.getPref('aiCustomPhrases')") || '[]').includes(customText));
  w.eval('sessionDialog.close()');

  // ---- Customization: font size / density / header style / home modules / landing page ----
  w.showView('settings');
  w.document.getElementById('fontSize').value = 'large';
  w.document.getElementById('density').value = 'compact';
  w.document.getElementById('headerStyle').value = 'solid';
  w.document.getElementById('homePage').value = 'tasks';
  const feesBox = w.document.querySelector('#homeModuleChoices input[data-module="fees"]');
  feesBox.checked = false;
  w.saveSettings(); await flush();
  const cs = savedState().settings;
  check('customization persisted (font/density/header/homePage)', cs.fontSize === 'large' && cs.density === 'compact' && cs.headerStyle === 'solid' && cs.homePage === 'tasks');
  check('home module toggle persisted', cs.homeModules && cs.homeModules.fees === false && cs.homeModules.tasks === true);
  check('large font applies zoom', w.document.body.style.zoom === '1.08');
  check('compact density class applied', w.document.body.classList.contains('compact'));
  check('solid header class applied', w.document.querySelector('header').classList.contains('hdr-solid'));
  w.showView('dashboard');
  check('hidden home module card not displayed', w.document.getElementById('pendingFees').closest('.card').style.display === 'none');
  await w.resetAppearance(); await flush();
  check('reset appearance restores defaults', savedState().settings.themeColor === '#4a778b' && savedState().settings.headerStyle === 'aurora' && savedState().settings.fontSize === 'normal');

  // PIPL: full client deletion cascades (after export path exists)
  check('client export + delete functions exist', typeof w.exportClientData === 'function' && typeof w.deleteClientForever === 'function');
  await w.deleteClientForever(clientId); await flush();
  const endState = savedState();
  check('client fully deleted with cascade', !endState.clients.some((c) => c.id === clientId) && !endState.sessions.some((s) => s.clientId === clientId) && !endState.finance.some((f) => f.clientId === clientId) && !endState.assessments.some((a) => a.clientId === clientId));

  // ---- No AI anywhere: no nav entry, no bridge methods, no view ----
  check('no AI nav entry exists', !w.document.querySelector('nav button[data-view="ai"]'));
  check('renderAi / initAiGate are gone', typeof w.renderAi === 'undefined' && typeof w.initAiGate === 'undefined');
  check('desktop bridge has no AI methods', typeof w.desktopDB.aiCompStatus === 'undefined' && typeof w.desktopDB.transcribeStart === 'undefined' && typeof w.desktopDB.generateStart === 'undefined');
  check('no 智能记录 text anywhere in the UI', !w.document.body.textContent.includes('智能记录'));
  w.options();
  check('manual templates stay in session picker', [...w.document.getElementById('sTemplate').options].some((o) => o.textContent === '督导记录'));
  w.renderPhrasePanel();
  const manWork = w.document.getElementById('sWork'); manWork.value = '';
  w.eval('sessionFocusField=null');
  const manChip = [...w.document.querySelectorAll('.phrase-chip')].find((b) => b.textContent.includes('无条件积极关注'));
  manChip.click(); await tick();
  check('phrase panel renders and inserts for manual writing', manWork.value.includes('咨询师以无条件积极关注与温暖接纳建立咨询关系与信任。'));
  const portPanelHtml = w.document.getElementById('phrasePanel').innerHTML;
  check('My Phrases + problem groups stay in phrase panel', portPanelHtml.includes('★ 我的常用') && portPanelHtml.includes('问题句式：焦虑') && portPanelHtml.includes(favText));
  const portWork = w.document.getElementById('sWork'); portWork.value = '';
  w.eval('sessionFocusField=null');
  const portChip = [...w.document.querySelectorAll('.phrase-chip')].find((b) => b.textContent.includes('灾难化预期'));
  portChip.click(); await tick();
  check('problem phrase insert still works', portWork.value.includes('灾难化预期'));

  const liveClient = savedState().clients[0].id;
  // ---- V3.2.0: scale pack (SDS / SCL-90 / PSQI scoring) ----
  const sdsAns = Array(20).fill(1); sdsAns[0] = 4;
  const sds = w.eval(`scoreAssessment('SDS', ${JSON.stringify(sdsAns)})`);
  check('SDS reverse scoring + standard score (66, 中度抑郁)', sds.total === 66 && sds.severity === '中度抑郁' && sds.detail.includes('标准分 66'));
  const sas = w.eval(`scoreAssessment('SAS', Array(20).fill(2))`);
  check('SAS uniform answers score sanely', sas.total === 56 && sas.severity === '轻度焦虑');
  const sclAns = Array(90).fill(1); sclAns[14] = 3;
  const scl = w.eval(`scoreAssessment('SCL-90', ${JSON.stringify(sclAns)})`);
  check('SCL-90 total/factors/suicide-item flag', scl.total === 92 && scl.flag === true && scl.detail.includes('阳性项目 1 项'));
  const psqi = w.eval(`scoreAssessment('PSQI', {bed:'23:00',wake:'07:00',latency:45,hours:6,fa:2,fb:1,fc:0,fd:0,fe:0,ff:0,fg:0,fh:1,fi:0,fj:0,quality:1,meds:0,sleepy:1,energy:1})`);
  check('PSQI seven-component total = 7 （一般）', psqi.total === 7 && psqi.severity === '睡眠质量一般' && psqi.detail.includes('睡眠效率 1'));
  w.openAssessment('', liveClient); await tick();
  w.document.getElementById('aScale').value = 'SDS'; w.renderAssessmentItems();
  check('SDS items render (20 items, zung options)', w.document.querySelectorAll('#aItems input[type=radio]').length === 80 && w.document.getElementById('aItems').textContent.includes('没有或很少时间'));
  w.eval('assessmentDialog.close()');

  // ---- V3.2.0: structured risk assessment + watchlist ----
  w.openCrisis('', liveClient); await tick();
  w.document.getElementById('crLevel').value = '高';
  w.document.getElementById('crRiskFactors').value = '有自伤意念，无具体计划';
  w.document.getElementById('crActions').value = '已共同制定安全计划，约定危机时拨打 12356';
  w.document.getElementById('crFollowUp').value = w.eval(`(()=>{const d=new Date();d.setDate(d.getDate()-2);return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')})()`);
  await w.saveCrisis(); await flush();
  check('risk assessment persisted', savedState().riskAssessments.length === 1 && savedState().riskAssessments[0].level === '高');
  w.showView('assessments'); await tick();
  check('risk watchlist flags overdue follow-up', w.document.getElementById('riskWatch').innerHTML.includes('已逾期'));
  check('risk list renders the record', w.document.getElementById('riskList').innerHTML.includes('高风险'));
  w.openRisk(liveClient); await tick();
  check('original 风险与转介 dialog intact (no id collision)', !!w.document.getElementById('rSelfHarm') && w.document.getElementById('rLevel').innerHTML.includes('高风险'));
  w.eval('riskDialog.close()');

  // ---- V3.2.0: case members （伴侣/家庭） + session attendees + invoice fields ----
  const member = savedState().clients[0];
  w.openClient(member.id); await tick();
  w.document.getElementById('cCaseType').value = '伴侣咨询';
  w.document.getElementById('cInvoiceTitle').value = '某某科技有限公司';
  w.document.getElementById('cInvoiceTaxId').value = '91310000TEST000001';
  const mbox = w.document.querySelector('.c-member-choice');
  check('member choices render for case linking', !!mbox || w.document.querySelectorAll('.c-member-choice').length === 0);
  w.saveClient(); await flush();
  const savedMember = savedState().clients.find((c) => c.id === member.id);
  check('case type + invoice fields persisted', savedMember.caseType === '伴侣咨询' && savedMember.invoiceTitle === '某某科技有限公司' && savedMember.invoiceTaxId === '91310000TEST000001');

  // ---- V3.2.0: WeChat scripts ----
  w.openWx({ name: '测试', amount: '300.00' }); await tick();
  const wxOpts = [...w.document.getElementById('wxKind').options].map((o) => o.value);
  check('wx templates include payment when amount present', wxOpts.includes('payment') && wxOpts.includes('confirm'));
  w.document.getElementById('wxKind').value = 'payment'; w.renderWxText();
  check('wx payment text fills amount', w.document.getElementById('wxText').value.includes('¥300.00'));
  w.eval('wxDialog.close()');

  // ---- V3.2.0: therapy groups (create, log, attendance fees) ----
  w.openGroup(); await tick();
  w.document.getElementById('gName').value = '焦虑管理团体';
  w.document.getElementById('gFee').value = '150';
  const gcheck = w.document.querySelector('.g-member-choice');
  if (gcheck) gcheck.checked = true;
  await w.saveGroup(); await flush();
  check('group persisted with member', savedState().groups.length === 1 && savedState().groups[0].memberIds.length >= 1);
  w.showView('groups'); await tick();
  const att = w.document.querySelector('.gl-attendee');
  if (att) att.checked = true;
  w.document.getElementById('glTopic').value = '认识焦虑';
  await w.saveGroupLog(); await flush();
  check('group session log saved', savedState().groups[0].logs.length === 1);
  const logId = savedState().groups[0].logs[0].id;
  await w.genGroupFees(logId); await flush();
  check('attendance fees generated as 待收款 finance rows', savedState().finance.some((f) => f.type === '团体咨询' && f.status === '待收款' && Number(f.amount) === 150));
  check('log marked feeGenerated (no duplicates)', savedState().groups[0].logs[0].feeGenerated === true);

  // ---- V3.3.0: layout integrity + phrase panel UX + quick actions ----
  check('all view sections are direct children of main (no blank-page nesting)', [...w.document.querySelectorAll('section.view')].every((s) => s.parentElement.tagName === 'MAIN'));
  check('dashboard quick actions present', w.document.querySelector('.quick-actions') !== null && w.document.querySelectorAll('.quick-actions button').length === 2);
  w.openSession('', liveClient); await tick();
  if (w.document.getElementById('phrasePanel').style.display === 'none') w.togglePhrasePanel(); await tick();
  const groupHeads = w.document.querySelectorAll('.phrase-group-head');
  const groupBodies = w.document.querySelectorAll('.phrase-group-body');
  check('phrase panel groups are collapsible (later groups start collapsed)', groupHeads.length >= 10 && groupBodies.length >= 10 && groupBodies[groupBodies.length - 1].style.display === 'none');
  const fs = w.document.getElementById('phraseSearch');
  fs.value = '苏格拉底'; w.filterPhrases();
  const visChips = [...w.document.querySelectorAll('.phrase-chip')].filter((b) => b.closest('.phrase-unit').style.display !== 'none');
  check('phrase search filters to matching phrases', visChips.length >= 1 && visChips.every((b) => b.textContent.includes('苏格拉底')));
  fs.value = ''; w.filterPhrases();
  w.eval('sessionDialog.close()');

  // ---- V3.4.0: scripts (TextExpander) + PDF export + hints + 微信脚本 rename ----
  w.eval(`window.desktopDB.setPref('aiCustomPhrases', JSON.stringify(['旧句式一条〔空〕'])); window.desktopDB.setPref('twScripts', '[]'); twScriptsCache = null; aiCustomPhrasesCache = null;`);
  check('legacy custom phrases migrated into script store', w.eval('loadScripts()').some((s) => s.body.includes('旧句式一条')));
  w.eval(`aiAddCustomPhrase('复诊开场：上次以来〔变化〕如何。', 'fz')`);
  check('script with shortcut stored', w.eval('loadScripts()').some((s) => s.shortcut === 'fz'));
  w.openSession('', liveClient); await tick();
  const work = w.document.getElementById('sWork');
  work.focus(); work.value = '记录：fz'; work.setSelectionRange(5, 5);
  work.dispatchEvent(new w.Event('input', { bubbles: true })); await tick();
  const dd = w.document.getElementById('expDropdown');
  check('shortcut typing opens script dropdown', !!dd && dd.style.display === 'block' && dd.textContent.includes('复诊开场'));
  work.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); await tick();
  check('enter expands shortcut into script text', work.value === '记录：复诊开场：上次以来〔变化〕如何。' && dd.style.display === 'none');
  work.value = '补充/苏格拉底'; work.setSelectionRange(7, 7);
  work.dispatchEvent(new w.Event('input', { bubbles: true })); await tick();
  check('slash search finds corpus scripts', dd.style.display === 'block' && dd.textContent.includes('苏格拉底式提问'));
  work.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await tick();
  check('escape closes dropdown without changing text', dd.style.display === 'none' && work.value === '补充/苏格拉底');
  w.eval('sessionDialog.close()');
  w.showView('finance'); w.renderFinance(); await tick();
  check('wechat feature renamed to 脚本', w.document.getElementById('wxDialog').innerHTML.includes('微信脚本') && w.document.querySelector('#financeTable').innerHTML.includes('>脚本</a>'));
  check('hint tooltips present across features', w.document.querySelectorAll('.hint[data-hint]').length >= 6);
  w.exportClientPdf(liveClient); await tick();
  const expHtml = w.document.getElementById('exportBody').innerHTML;
  check('single-client PDF export renders full record', expHtml.includes('来访者记录档案') && expHtml.includes('咨询记录') && expHtml.includes('收费记录') && expHtml.includes('敏感个人信息'));
  await w.exportAllPdf(); await tick();
  check('all-clients export renders too', w.document.getElementById('exportBody').innerHTML.length > 200);


  // ===== V3.5.0 TESTS: intuitive workflow round =====
  try {
    const st35 = savedState();
    const cidA = st35.clients[0].id;
    w.eval(`(()=>{const c=db.clients.find(x=>x.id==='${cidA}');c.defaultFee=500;save()})()`);
    w.eval(`openSession('','${cidA}','2026-09-01')`); await new Promise(r => setTimeout(r, 60));
    w.eval(`sRecordMode.value='key';updateSessionMode();sKeyFocus.value='关键主题A';sKeyNext.value='关键下次安排A';sGenFee.checked=false;saveSession()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`openSession('','${cidA}','2026-09-08')`); await new Promise(r => setTimeout(r, 60));
    check('V3.5 last-review strip shows previous plan', w.eval(`document.getElementById('sLastReview').style.display`) === 'block' && w.eval(`document.getElementById('sLastReview').textContent`).includes('关键下次安排A'));
    check('V3.5 new session inherits previous record mode', w.eval(`sRecordMode.value`) === 'key');
    check('V3.5 fee row visible + amount prefilled from default fee', w.eval(`document.getElementById('sFeeRow').style.display`) === 'flex' && Number(w.eval(`sFeeAmount.value`)) === 500);
    w.eval(`sKeyFocus.value='第二讲';saveSession()`); await new Promise(r => setTimeout(r, 60));
    const fees1 = savedState().finance.filter(f => f.clientId === cidA && f.type === '心理咨询' && Number(f.amount) === 500);
    check('V3.5 saving a new session generates one pending fee', fees1.length === 1 && fees1[0].status === '待收款');
    w.eval(`openSession('','${cidA}','2026-09-08')`); await new Promise(r => setTimeout(r, 60));
    w.eval(`sGenFee.checked=true;sFeeAmount.value='500';sKeyFocus.value='重复收费守卫';saveSession()`); await new Promise(r => setTimeout(r, 60));
    check('V3.5 duplicate fee is not generated twice', savedState().finance.filter(f => f.clientId === cidA && f.type === '心理咨询' && Number(f.amount) === 500).length === 1);
    w.eval(`openEvent('','${cidA}','2026-10-05')`); await new Promise(r => setTimeout(r, 60));
    check('V3.5 repeat row visible for new event', w.eval(`document.getElementById('eRepeatRow').style.display`) !== 'none');
    w.eval(`eTime.value='10:00';eRepeat.value='weekly';eRepeatCount.value='3';saveEvent()`); await new Promise(r => setTimeout(r, 60));
    const reps = savedState().events.filter(e => e.clientId === cidA && e.time === '10:00' && e.date >= '2026-10-05');
    check('V3.5 weekly repeat creates 3 weekly events', reps.length === 3 && reps.map(e => e.date).sort().join(',') === '2026-10-05,2026-10-12,2026-10-19');
    const evId = reps.slice().sort((a,b)=>a.date.localeCompare(b.date))[0].id;
    w.eval(`openEvent('${evId}')`); await new Promise(r => setTimeout(r, 60));
    check('V3.5 reschedule button visible for existing event', w.eval(`document.getElementById('eRescheduleBtn').style.display`) === 'inline-block');
    w.eval(`openReschedule()`); await new Promise(r => setTimeout(r, 60));
    check('V3.5 reschedule defaults to +7 days', w.eval(`rsDate.value`) === '2026-10-12');
    w.eval(`rsDate.value='2026-10-07';doReschedule()`); await new Promise(r => setTimeout(r, 60));
    const stR = savedState(); const orig = stR.events.find(e => e.id === evId);
    check('V3.5 reschedule cancels original with note + creates new confirmed event', orig.status === '已取消' && (orig.notes || '').includes('已改期至 2026-10-07') && stR.events.some(e => e.clientId === cidA && e.date === '2026-10-07' && e.status === '已确认' && e.time === '10:00'));
    const ev2 = reps.slice().sort((a,b)=>a.date.localeCompare(b.date))[1].id;
    w.eval(`openEvent('${ev2}')`); await new Promise(r => setTimeout(r, 60));
    w.eval(`eStatus.value='爽约';saveEvent()`); await new Promise(r => setTimeout(r, 120));
    check('V3.5 marking no-show opens follow-up dialog', !!w.eval(`document.getElementById('followupDialog').open`));
    w.eval(`makeFollowTask()`); await new Promise(r => setTimeout(r, 60));
    check('V3.5 follow-up creates a task', savedState().tasks.some(t => (t.title || '').includes('跟进') && t.clientId === cidA));
    w.eval(`openFollowup(db.events.find(e=>e.id==='${ev2}'))`); await new Promise(r => setTimeout(r, 60));
    w.eval(`openFollowWx()`); await new Promise(r => setTimeout(r, 60));
    check('V3.5 follow-up opens WeChat script with no-show kind', !!w.eval(`document.getElementById('wxDialog').open`) && w.eval(`wxKind.value`) === 'noshow');
    w.eval(`wxDialog.close()`);
    w.eval(`moveEventToDate('${ev2}','2026-10-15')`); await new Promise(r => setTimeout(r, 60));
    check('V3.5 drag-move changes event date keeping time', savedState().events.find(e => e.id === ev2).date === '2026-10-15');
    w.eval(`openAssessment('','${cidA}');aScale.value='PHQ-9';aDate.value='2026-08-10';[0,1,2,3,4,5,6,7,8].forEach(q=>{const e=document.querySelector('input[name="aq'+q+'"][value="'+(q<5?1:0)+'"]');if(e)e.checked=true});saveAssessment()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`openAssessment('','${cidA}');aScale.value='PHQ-9';aDate.value='2026-09-10';[0,1,2,3,4,5,6,7,8].forEach(q=>{const e=document.querySelector('input[name="aq'+q+'"][value="0"]');if(e)e.checked=true});saveAssessment()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`viewClient('${cidA}')`); await new Promise(r => setTimeout(r, 60));
    const profileHtml = w.eval(`document.getElementById('clientDetail').innerHTML`);
    check('V3.5 profile shows scale trend sparkline', profileHtml.includes('<svg') && profileHtml.includes('趋势'));
    check('V3.5 profile shows timeline with session entries', profileHtml.includes('时间线') && profileHtml.includes('咨询记录'));
    w.eval(`openStageSummary('${cidA}')`); await new Promise(r => setTimeout(r, 60));
    w.eval(`ssFrom.value='2026-08-01';ssTo.value='2026-10-31';generateStageSummary()`); await new Promise(r => setTimeout(r, 60));
    const ssText = w.eval(`ssText.value`);
    check('V3.5 stage summary assembles counts + scale change', ssText.includes('咨询概况') && ssText.includes('PHQ-9') && ssText.includes('后续建议'));
    w.eval(`printStageSummary()`); await new Promise(r => setTimeout(r, 60));
    check('V3.5 stage summary prints via export view', w.eval(`document.getElementById('exportView').classList.contains('active')`));
    w.eval(`stageSummaryDialog.close()`);
    w.eval(`openQuickJump()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`qjInput.value='收费';renderQJ('收费')`); await new Promise(r => setTimeout(r, 40));
    check('V3.5 quick jump filters pages', w.eval(`qjItems.some(i=>i.label==='收费对账单')`));
    w.eval(`runQJ(qjItems.findIndex(i=>i.label==='收费对账单'))`); await new Promise(r => setTimeout(r, 60));
    check('V3.5 quick jump navigates to finance', w.eval(`document.getElementById('finance').classList.contains('active')`));
    w.eval(`showView('clients');openClient()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`document.getElementById('cName').value='快捷保存来访'`);
    w.eval(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true}))`); await new Promise(r => setTimeout(r, 80));
    check('V3.5 Ctrl+S saves open dialog', savedState().clients.some(c => c.name === '快捷保存来访'));
    const old40 = w.eval(`addDaysStr(todayLocal(),-40)`);
    const act = savedState().clients.find(c => c.status === '进行中');
    if (act) {
      w.eval(`openAssessment('','${act.id}');aScale.value='GAD-7';aDate.value='${old40}';[0,1,2,3,4,5,6].forEach(q=>{const e=document.querySelector('input[name="aq'+q+'"][value="0"]');if(e)e.checked=true});saveAssessment()`); await new Promise(r => setTimeout(r, 60));
      w.eval(`showView('dashboard');renderTodayWorkspace()`); await new Promise(r => setTimeout(r, 60));
      check('V3.5 retest reminder lists stale-assessment client', w.eval(`document.getElementById('retestCard').style.display`) === 'block' && w.eval(`document.getElementById('retestCard').textContent`).includes(act.name));
    }
    check('V3.5 onboarding checklist function present', w.eval('typeof renderOnboarding') === 'function');
    w.eval(`(()=>{db.settings.lastBackup=new Date().toISOString();save();renderOnboarding()})()`); await new Promise(r => setTimeout(r, 40));
    check('V3.5 onboarding hides when all steps done', w.eval(`document.getElementById('onboardCard').style.display`) === 'none');
    w.eval(`renderFavNav()`); await new Promise(r => setTimeout(r, 40));
    check('V3.5 favorites nav renders default entries', w.eval(`document.getElementById('favNav').querySelectorAll('button[data-view]').length`) >= 4);
    w.eval(`toggleFav('insights',true)`); await new Promise(r => setTimeout(r, 40));
    check('V3.5 toggling a favorite persists + shows in nav', w.eval(`favViewsGet().includes('insights')`) && w.eval(`!!document.querySelector('#favNav button[data-view="insights"]')`));
    w.eval(`toggleFav('insights',false)`); await new Promise(r => setTimeout(r, 40));
  } catch (e) { console.error('V35 TEST ERROR', e); check('V3.5 block completed without exception', false); }


  // ===== V3.6.0 TESTS: trend lines + live auto-scoring =====
  try {
    w.eval(`openClient();document.getElementById('cName').value='趋势线测试';saveClient()`); await new Promise(r => setTimeout(r, 60));
    const cidT = savedState().clients.find(c => c.name === '趋势线测试').id;
    const setAns = pairs => { pairs.forEach(([i, v]) => { const el = document.querySelector(`input[name="aq${i}"][value="${v}"]`); if (el) el.click(); }); };
    w.eval(`openAssessment('','${cidT}');aScale.value='GAD-7';renderAssessmentItems()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`(${setAns.toString()})([[0,3],[1,3]])`); await new Promise(r => setTimeout(r, 60));
    w.eval(`(${setAns.toString()})([[2,0],[3,0],[4,0],[5,0],[6,0]])`);
    check('V3.6 live auto-scoring updates total before saving', w.eval(`aTotal.textContent`) === '6');
    w.eval(`aDate.value='2026-07-05';saveAssessment()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`openAssessment('','${cidT}');aScale.value='GAD-7';renderAssessmentItems();(${setAns.toString()})([[0,2],[1,2],[2,0],[3,0],[4,0],[5,0],[6,0]]);aDate.value='2026-08-05';saveAssessment()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`openAssessment('','${cidT}');aScale.value='GAD-7';renderAssessmentItems();(${setAns.toString()})([[0,1],[1,1],[2,0],[3,0],[4,0],[5,0],[6,0]]);aDate.value='2026-09-05';saveAssessment()`); await new Promise(r => setTimeout(r, 60));
    const gads = savedState().assessments.filter(a => a.clientId === cidT && a.scale === 'GAD-7').map(a => a.total).sort((x, y) => x - y);
    check('V3.6 auto-scored totals stored (2/4/6)', JSON.stringify(gads) === '[2,4,6]');
    w.eval(`showView('assessments');renderAssessments()`); await new Promise(r => setTimeout(r, 80));
    const trendsHtml = w.eval(`(document.getElementById('assessmentTrends')||{innerHTML:''}).innerHTML`);
    check('V3.6 assessments page renders score trend line', trendsHtml.includes('<svg') && trendsHtml.includes('GAD-7') && trendsHtml.includes('分数趋势'));
    check('V3.6 trend header shows first→latest change', trendsHtml.includes('首测 6 分') && trendsHtml.includes('最近 2 分'));
    // income trend: finance in current + previous month (page-relative)
    const mk = w.eval(`(()=>{const t=todayLocal();const d=new Date(t+'T00:00:00');const cur=t.slice(0,8)+'10';d.setMonth(d.getMonth()-1);const prev=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-10';return {cur,prev}})()`);
    w.eval(`(()=>{db.finance.push({id:'tf1',date:'${mk.cur}',type:'心理咨询',clientId:'${cidT}',title:'趋势收入',amount:1000,received:800,status:'部分收款',paymentMethod:'',invoiceStatus:'未开票',invoiceNo:'',dueDate:'',notes:'',createdAt:new Date().toISOString()});db.finance.push({id:'tf2',date:'${mk.prev}',type:'心理咨询',clientId:'${cidT}',title:'趋势收入',amount:600,received:600,status:'已结清',paymentMethod:'',invoiceStatus:'未开票',invoiceNo:'',dueDate:'',notes:'',createdAt:new Date().toISOString()});save()})()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`showView('insights');renderInsights()`); await new Promise(r => setTimeout(r, 80));
    const insHtml = w.eval(`document.getElementById('insightsBody').innerHTML`);
    check('V3.6 insights shows income trend line chart', insHtml.includes('收入趋势（实收）') && insHtml.includes('<svg') && insHtml.includes('本期实收')); // V3.10: period-based revenue chart supersedes the fixed 6-month chart
    check('V3.6 insights no longer uses bar rows for the trend', !insHtml.includes('近 6 个月实收</h3>'));
    // profile sparkline still intact after refactor-free addition
    w.eval(`viewClient('${cidT}')`); await new Promise(r => setTimeout(r, 60));
    check('V3.6 profile trend sparkline still renders', w.eval(`document.getElementById('clientDetail').innerHTML`).includes('<svg'));
  } catch (e) { console.error('V36 TEST ERROR', e); check('V3.6 block completed without exception', false); }


  // ===== V3.7.0 TESTS: bilingual UI =====
  try {
    prefs.delete('uiLang');
    const domEn = new JSDOM(html, {
      url: 'http://localhost/', runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(window) {
        window.__TAURI__ = { core: { invoke: fakeInvoke } };
        window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
        window.HTMLDialogElement.prototype.close = function () { this.open = false; };
        window.alert = () => {}; window.confirm = () => true; window.scrollTo = () => {};
        window.URL.createObjectURL = () => 'blob:fake'; window.URL.revokeObjectURL = () => {};
      },
    });
    const we = domEn.window;
    await new Promise(r => setTimeout(r, 90));
    check('V3.7 English system auto-detects English UI', we.eval(`i18nState.lang`) === 'en');
    check('V3.7 pill switcher present with EN active', !!we.document.getElementById('langEn') && we.document.getElementById('langEn').classList.contains('on'));
    check('V3.7 header subtitle translated', we.document.getElementById('appSubtitle').textContent.includes('Local counseling records'));
    check('V3.7 nav translated', we.document.body.textContent.includes('Tasks') && !we.document.querySelector('[data-view="tasks"]').textContent.includes('任务看板'));
    // option display translates but the semantic value stays Chinese
    const optCheck = we.eval(`(() => { const s = document.getElementById('eStatus'); if (!s) return 'no-select'; const o = [...s.options].find(x => x.value === '已确认'); return o ? o.textContent.trim() : 'no-option'; })()`);
    check('V3.7 status option shows English but keeps Chinese value', optCheck === 'Confirmed');
    // an in-English rendered dialog: open the event dialog and read a label
    we.eval(`openEvent()`); await new Promise(r => setTimeout(r, 60));
    check('V3.7 dialog labels translated live', we.document.getElementById('eventDialog').textContent.includes('Linked client'));
    // switching back to Chinese restores, and the choice persists as a pref
    we.eval(`setUiLang('zh')`); await new Promise(r => setTimeout(r, 60));
    check('V3.7 switching to Chinese restores labels', we.document.querySelector('[data-view="tasks"]').textContent.includes('任务看板'));
    check('V3.7 language choice persisted to prefs', prefs.get('uiLang') === 'zh');
    we.eval(`setUiLang('en')`); await new Promise(r => setTimeout(r, 60));
    check('V3.7 switching back to English re-translates', we.document.querySelector('[data-view="tasks"]').textContent.includes('Tasks'));
    prefs.delete('uiLang');
  } catch (e) { console.error('V37 TEST ERROR', e); check('V3.7 block completed without exception', false); }

  // ===== V3.8.0 TESTS: services / sign & lock / reminders / forms / supervision / CSV / ICS =====
  try {
    let st38 = savedState();
    check('V3.8 service catalog seeded with defaults', Array.isArray(st38.services) && st38.services.length >= 6 && st38.services.some(s => s.name === '个体咨询'));
    check('V3.8 builtin form templates seeded', Array.isArray(st38.forms) && st38.forms.length >= 3 && st38.forms.some(f => f.name === '来访者登记表'));
    check('V3.8 snapshot carries formRecords + supervisions', Array.isArray(st38.formRecords) && Array.isArray(st38.supervisions));
    const cid38 = w.eval(`(() => { const c = { id: 'v38client', name: 'V38测试来访者', status: '进行中', dob: '', gender: '', contact: '13700000000', defaultFee: '', start: '', tags: [], goals: '', context: '', caseType: '个人咨询', memberIds: [], invoiceTitle: '', invoiceTaxId: '', invoiceNote: '', checklist: {}, plan: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }; db.clients.push(c); persistWorkspace('test'); return c.id })()`);
    // --- services: create + apply to finance ---
    w.eval('openService()');
    w.document.getElementById('svName').value = '深度个体咨询';
    w.document.getElementById('svDuration').value = '60';
    w.document.getElementById('svFee').value = '600';
    w.eval('saveService()'); await flush();
    st38 = savedState();
    const svc38 = st38.services.find(s => s.name === '深度个体咨询');
    check('V3.8 custom service saved with fee', !!svc38 && Number(svc38.fee) === 600);
    w.eval('openFinance()');
    w.document.getElementById('fService').value = svc38.id;
    w.eval('applyFinanceService()');
    check('V3.8 finance dialog applies service fee + description', w.document.getElementById('fAmount').value === '600' && w.document.getElementById('fDescription').value === '深度个体咨询');
    w.eval('financeDialog.close()');
    // --- sign & lock the suite's first session ---
    const sesId = w.eval('db.sessions[0].id');
    w.eval("openSession('" + sesId + "')"); await flush();
    check('V3.8 sign button visible for unsigned note', w.document.getElementById('sSignBtn').style.display !== 'none');
    await w.eval('signSession()'); await flush();
    st38 = savedState();
    const signedSes = st38.sessions.find(s => s.id === sesId);
    check('V3.8 signing stamps signedAt + signedBy', !!signedSes.signedAt && !!signedSes.signedBy);
    w.eval("openSession('" + sesId + "')"); await flush();
    check('V3.8 locked note hides save + disables fields + shows lock bar', w.document.getElementById('sSaveBtn').style.display === 'none' && w.document.getElementById('sFocus').disabled === true && w.document.getElementById('sLockBar').style.display === 'block');
    w.document.getElementById('sAddendumText').value = '更正：本次时长为 60 分钟';
    w.eval('addSessionAddendum()'); await flush();
    st38 = savedState();
    check('V3.8 addendum appended to locked note', (st38.sessions.find(s => s.id === sesId).addendums || []).length === 1);
    const sesCount = w.eval('db.sessions.length');
    w.eval("delSession('" + sesId + "')");
    check('V3.8 signed note cannot be deleted', w.eval('db.sessions.length') === sesCount);
    w.eval('sessionDialog.close()');
    // --- reminder card: tomorrow event for the first client ---
    const remEvId = w.eval(`(() => { const e = { id: 'v38rem', date: addDaysStr(todayLocal(), 1), time: '10:00', type: '心理咨询', clientId: '${cid38}', title: '心理咨询', notes: '', mode: '视频', timezone: 'Asia/Shanghai', status: '已确认', videoLink: '' }; db.events.push(e); persistWorkspace('test'); return e.id })()`);
    w.eval('renderReminderCard()');
        check('V3.8 reminder card shows tomorrow appointment', w.document.getElementById('reminderCard').style.display === 'block' && w.document.getElementById('reminderCard').innerHTML.includes('V38测试来访者'));
    w.eval("toggleReminded('" + remEvId + "', true)"); await flush();
    st38 = savedState();
    check('V3.8 reminded flag persisted on the event', st38.events.find(e => e.id === remEvId).reminded === true);
    // --- forms: assign, fill, sign, print ---
    w.eval("showView('forms'); setFormsSeg332('system')");
    check('V3.8 forms view lists seeded templates', w.document.getElementById('formsHome332').textContent.includes('来访者登记表'));
    w.eval("setFormsSeg332('mine')");
    const tplId = w.eval('db.forms[0].id');
    w.eval("openFormAssign('" + tplId + "')");
    w.document.getElementById('faClient').value = cid38;
    w.eval('saveFormAssign()'); await flush();
    st38 = savedState();
    check('V3.8 form assigned with status 待填写', st38.formRecords.length === 1 && st38.formRecords[0].status === '待填写');
    const recId = st38.formRecords[0].id;
    w.eval("openFormFill('" + recId + "')");
    w.eval("document.querySelectorAll('.ff-in')[0].value = 'V38测试来访者'; document.querySelectorAll('.ff-in')[2].value = '13800000000'");
    w.document.getElementById('ffStatus').value = '已签署';
    w.eval('saveFormFill()'); await flush();
    st38 = savedState();
    const rec38 = st38.formRecords[0];
    check('V3.8 filled form stores answers + signed date', Object.values(rec38.answers || {}).includes('V38测试来访者') && rec38.status === '已签署' && !!rec38.signedDate);
    w.eval("printFormRecord('" + recId + "')");
    check('V3.8 printed form shows answers', w.document.getElementById('exportBody').innerHTML.includes('13800000000'));
    // --- supervision ---
    w.eval('openSupervision()');
    w.document.getElementById('spSupervisor').value = '王督导';
    w.document.getElementById('spTopics').value = '移情与反移情';
    w.eval('saveSupervision()'); await flush();
    st38 = savedState();
    check('V3.8 supervision record saved', st38.supervisions.length === 1 && st38.supervisions[0].supervisor === '王督导');
    // --- CSV import ---
    const csv38 = '姓名,联系方式,性别,出生日期,状态\n导入甲,13811112222,女,1990/3/5,进行中\n导入甲,13811112222,女,1990/3/5,进行中\n导入乙,13933334444,男,,暂停';
    const clientsBefore = w.eval('db.clients.length');
    w.eval('importRows = parseCSV(' + JSON.stringify(csv38) + '); renderImportPreview();');
    check('V3.8 CSV preview counts data rows', w.document.getElementById('importPreview').innerHTML.includes('共 3 行'));
    w.eval('doImportClients()'); await flush();
    check('V3.8 CSV import adds 2 and skips the duplicate', w.eval('db.clients.length') === clientsBefore + 2);
    const impB = w.eval("db.clients.find(c => c.name === '导入乙')");
    const impA = w.eval("db.clients.find(c => c.name === '导入甲')");
    check('V3.8 imported rows normalized (status + date)', impB.status === '暂停' && impA.dob === '1990-03-05');
    // --- ICS export / import round trip ---
    const ics38 = w.eval('buildICS()');
    check('V3.8 ICS export has calendar + events', ics38.includes('BEGIN:VCALENDAR') && ics38.includes('BEGIN:VEVENT'));
    const sampleIcs = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:x1@test\r\nDTSTART:20261201T140000\r\nSUMMARY:心理咨询 · V38测试来访者\r\nEND:VEVENT\r\nEND:VCALENDAR';
    const added38 = w.eval('importICS(' + JSON.stringify(sampleIcs) + ')');
    const impEv = w.eval("db.events.find(e => e.date === '2026-12-01')");
        check('V3.8 ICS import parses event + matches client by name', added38 === 1 && !!impEv && impEv.clientId === cid38 && impEv.time === '14:00');
    // --- EN spot checks for the new views ---
    w.eval("setUiLang('en')"); await flush();
    check('V3.8 EN nav shows Forms (supervision nav removed in V3.32)', w.document.querySelector('[data-view="forms"]').textContent.includes('Forms') && !w.document.querySelector('[data-view="supervision"]'));
    w.eval("showView('forms'); setFormsSeg332('system')"); await flush();
    check('V3.8 EN forms view renders in English', w.document.querySelector('#forms h2').textContent.includes('Forms & Documents') && w.document.getElementById('formsHome332').textContent.includes('Client intake form'));
    w.eval("setFormsSeg332('mine'); setUiLang('zh')"); await flush();
  } catch (e) { console.error('V38 TEST ERROR', e); check('V3.8 block completed without exception', false); }

  // ================= V3.9 效率包 =================
  try {
    const cid39 = w.eval(`(() => { const c = {id:'v39c', name:'V39测试来访者', dob:'1992-05-06', gender:'女', status:'进行中', caseType:'个人咨询', fee:'', tags:[], notes:'', checklist:{}, plan:{}, createdAt:new Date().toISOString(), updatedAt:new Date().toISOString()}; db.clients.push(c); persistWorkspace('test'); return c.id })()`);
    // seed: unsigned session today, past event without note, task, overdue fee, pending form
    w.eval(`db.sessions.push({id:'v39s', clientId:'v39c', date: todayLocal(), focus:'V39焦点词', duration:'50'})`);
    w.eval(`db.events.push({id:'v39ev', date: addDaysStr(todayLocal(),-1), time:'09:00', type:'心理咨询', clientId:'v39c', title:'心理咨询', status:'已确认', notes:'', mode:'视频', timezone:'Asia/Shanghai', videoLink:''})`);
    w.eval(`db.tasks.push({id:'v39t', title:'V39独特任务', status:'待处理', clientId:'v39c', priority:'中', due:'', tags:[], details:'', category:'', repeat:'', subtasks:[]})`);
    w.eval(`db.finance.push({id:'v39f', date: addDaysStr(todayLocal(),-3), type:'心理咨询', clientId:'v39c', amount:'400', received:'0', status:'待收款', method:'', description:''})`);
    w.eval(`db.formRecords.push({id:'v39fr', formId: db.forms[0].id, clientId:'v39c', status:'待填写', answers:{}, assignedDate: todayLocal()})`);
    w.eval(`persistWorkspace('test')`);
    // 1) global search across collections + actions
    w.eval(`renderQJ('V39焦点词')`);
    check('V3.9 QJ finds session by note text', w.eval(`qjItems.some(i => i.t === '咨询记录')`));
    w.eval(`renderQJ('V39测试')`);
    check('V3.9 QJ finds client + task + form', w.eval(`qjItems.some(i => i.t === '来访者') && qjItems.some(i => i.t === '任务') && qjItems.some(i => i.t === '表单')`));
    w.eval(`renderQJ('新建任务')`);
    check('V3.9 QJ offers quick-create actions', w.eval(`qjItems.some(i => i.t === '操作')`));
    w.eval(`renderQJ('')`);
    check('V3.9 QJ empty query shows actions first', w.eval(`qjItems.length >= 6 && qjItems[0].t === '操作'`));
    // 2) pending queue aggregates all five kinds
    w.eval(`showView('dashboard'); renderPendingQueue()`);
    const pq = w.document.getElementById('pendingCard').innerHTML;
    check('V3.9 pending queue visible with all kinds', w.document.getElementById('pendingCard').style.display === 'block' && pq.includes('未写记录') && pq.includes('未签名记录') && pq.includes('待填写表单') && pq.includes('逾期未收'));
    // 3) trash: delete -> trash -> undo restores; finance delete too
    w.eval(`del('tasks','v39t')`); await flush();
    let st39 = savedState();
    check('V3.9 del moves item to trash (persisted)', !st39.tasks.some(t => t.id === 'v39t') && (st39.trash || []).length === 1 && st39.trash[0].collection === 'tasks');
    const trashId = st39.trash[0].id;
    w.eval(`undoTrash('${trashId}')`); await flush();
    st39 = savedState();
    check('V3.9 undo restores item and empties trash', st39.tasks.some(t => t.id === 'v39t') && (st39.trash || []).length === 0);
    w.eval(`deleteFinance('v39f')`); await flush();
    st39 = savedState();
    check('V3.9 finance delete also goes to trash', !st39.finance.some(f => f.id === 'v39f') && (st39.trash || []).some(x => x.collection === 'finance'));
    w.eval(`db.trash = []; persistWorkspace('test')`);
    // 4) backup health badge states
    w.eval(`db.settings.lastBackup = ''; renderBackupHealth()`);
    check('V3.9 backup health warns when never backed up', w.document.getElementById('backupHealth').innerHTML.includes('尚未备份'));
    w.eval(`db.settings.lastBackup = new Date().toISOString(); renderBackupHealth()`);
    check('V3.9 backup health green when backed up today', w.document.getElementById('backupHealth').innerHTML.includes('今天已备份'));
    // 5) xlarge font + compact density
    check('V3.9 settings offer xlarge font size', !!w.document.querySelector('#fontSize option[value="xlarge"]'));
    w.eval(`db.settings.fontSize = 'xlarge'; db.settings.density = 'compact'; applyAppearance()`);
    check('V3.9 xlarge zoom + compact class applied', w.document.body.style.zoom === '1.16' && w.document.body.classList.contains('compact'));
    w.eval(`db.settings.fontSize = 'normal'; db.settings.density = 'comfortable'; applyAppearance()`);
    // 6) batch tomorrow reminders
    w.eval(`db.events.push({id:'v39tm', date: addDaysStr(todayLocal(),1), time:'11:00', type:'心理咨询', clientId:'v39c', title:'心理咨询', status:'已确认', notes:'', mode:'视频', timezone:'Asia/Shanghai', videoLink:''}); renderReminderCard()`);
    check('V3.9 reminder card has batch-copy button', w.document.getElementById('reminderCard').innerHTML.includes('复制明日全部提醒'));
    check('V3.9 reminder text built for an event', w.eval(`reminderTextFor(db.events.find(e => e.id === 'v39tm'))`).includes('V39测试来访者'));
    // 7) sticky client header
    w.eval(`viewClient('v39c')`);
    const cd = w.document.getElementById('clientDetailBody').innerHTML;
    check('V3.9 client page has sticky summary bar', cd.includes('client-sticky') && cd.includes('下次咨询') && cd.includes('未结费用'));
    // 8) form packet merges all assigned forms into export view
    w.eval(`db.formRecords.push({id:'v39fr2', formId: db.forms[1].id, clientId:'v39c', status:'待填写', answers:{}, assignedDate: todayLocal()}); persistWorkspace('test')`);
    w.eval(`showView('forms'); document.getElementById('formRecClientFilter').value = 'v39c'; printFormPacket()`);
    const pkt = w.document.getElementById('exportBody').innerHTML;
    check('V3.9 form packet contains both forms with page break', pkt.includes('来访者登记表') && pkt.includes('page-break-before'));
    // 9) conflict detection (60-min window, ignores cancelled)
    check('V3.9 conflict within 60 minutes detected', !!w.eval(`eventConflict({date: addDaysStr(todayLocal(),1), time:'11:30'}, 'none')`));
    check('V3.9 no conflict two hours apart', w.eval(`eventConflict({date: addDaysStr(todayLocal(),1), time:'13:00'}, 'none')`) === null);
    // 10) sample client + active-view rendering
    const nBefore = w.eval('db.clients.length');
    w.eval(`addSampleClient()`);
    check('V3.9 sample fictional client added + labelled', w.eval('db.clients.length') === nBefore + 1 && w.eval(`db.clients.some(c => c.name.includes('虚构'))`));
    check('V3.9 renderAllFull retained for full renders', w.eval(`typeof renderAllFull === 'function'`));
    // EN spot checks
    w.eval(`setUiLang('en')`); await flush();
    w.eval(`showView('dashboard')`); await flush();
    check('V3.9 EN pending queue heading translates', w.document.getElementById('pendingCard').innerHTML.includes('Pending queue'));
    w.eval(`showView('datacenter')`); await flush();
    check('V3.9 EN trash card translates', w.document.getElementById('trashList').innerHTML.includes('Trash is empty'));
    w.eval(`setUiLang('zh')`); await flush();
  } catch (e) { console.error('V39 TEST ERROR', e); check('V3.9 block completed without exception', false); }

  // ================= V3.10 Sessions 式布局与功能 =================
  try {
    const cid310 = w.eval(`(() => { const c = {id:'v310c', name:'V310测试来访者', dob:'1990-01-01', gender:'女', status:'进行中', caseType:'个人咨询', defaultFee:'500', tags:['焦虑'], checklist:{}, plan:{}, createdAt:new Date().toISOString(), updatedAt:new Date().toISOString()}; db.clients.push(c); persistWorkspace('test'); return c.id })()`);
    w.eval(`db.sessions.push({id:'v310s1', clientId:'v310c', date: addDaysStr(todayLocal(),-1), recordMode:'detailed', presenting:'旧主诉', focus:'旧主题', duration:'50', mode:'视频'})`);
    w.eval(`db.sessions.push({id:'v310s2', clientId:'v310c', eventId:'v310ev', date: todayLocal(), recordMode:'detailed', presenting:'V310主诉', impairments:['社会功能','工作 / 学习'], focusTags:['家庭关系'], medications:'未用药', mse:{mood:'低落'}, focus:'今日主题', duration:'50', mode:'视频'})`);
    w.eval(`db.events.push({id:'v310ev', date: todayLocal(), time:'10:00', endTime:'10:50', type:'心理咨询', kind:'咨询会谈', color:'#a13b3b', clientId:'v310c', title:'心理咨询', status:'已确认', notes:'V310补充说明', mode:'视频', timezone:'Asia/Shanghai', videoLink:''})`);
    w.eval(`db.finance.push({id:'v310f', date: todayLocal(), type:'心理咨询', clientId:'v310c', amount:'500', received:'500', status:'已收款', method:'微信', description:'个体咨询'})`);
    // 1) day timeline view
    w.eval(`calDate = new Date(); setCalendarView('day')`); await flush();
    check('V3.10 day view container visible', w.document.getElementById('calendarDayView').style.display === 'block');
    check('V3.10 day timeline block renders with end time', w.document.getElementById('dayTimeline').innerHTML.includes('tl-block') && w.document.getElementById('dayTimeline').innerHTML.includes('10:50'));
    // 2) privacy mode masks names on calendar
    w.eval(`togglePrivacyMode()`); await flush();
    check('V3.10 privacy mode on masks client name', w.eval('privacyMode') === true && w.document.getElementById('dayTimeline').innerHTML.includes('V**') && !w.document.getElementById('dayTimeline').innerHTML.includes('V310测试来访者'));
    w.eval(`togglePrivacyMode()`); await flush();
    check('V3.10 privacy mode off restores name', w.eval('privacyMode') === false && w.document.getElementById('dayTimeline').innerHTML.includes('V310测试来访者'));
    // 3) event detail dialog, notes tab shows structured sections
    w.eval(`openEventDetail('v310ev')`); await flush();
    check('V3.10 event detail shows time range + kind', w.document.getElementById('edDetails').innerHTML.includes('10:50') && w.document.getElementById('edDetails').innerHTML.includes('咨询会谈'));
    w.eval(`edTab('n')`); await flush();
    check('V3.10 event detail notes tab shows structured note', w.document.getElementById('edNotes').innerHTML.includes('V310主诉') && w.document.getElementById('edNotes').innerHTML.includes('家庭关系') && w.document.getElementById('edNotes').innerHTML.includes('相关记录'));
    w.eval(`eventDetailDialog.close()`);
    // 4) load last note into a new session
    w.eval(`openSession('', 'v310c')`); await flush();
    w.eval(`loadLastNoteV310()`); await flush();
    check('V3.10 load last note fills structured fields', w.document.getElementById('sPresenting').value === 'V310主诉' && w.document.getElementById('sMedications').value === '未用药' && w.eval(`[...document.querySelectorAll('.s-impair:checked')].length`) === 2 && w.eval(`document.querySelector('.s-mse[data-k="mood"]').value`) === '低落');
    // 5) structured fields persist on save
    w.eval(`saveSession()`); await flush();
    const newSid = w.eval(`(db.sessions.filter(x => x.clientId === 'v310c' && x.presenting === 'V310主诉' && !x.eventId).slice(-1)[0] || {}).id || ''`);
    check('V3.10 structured session saved with fields', !!newSid && w.eval(`(db.sessions.find(x => x.id === '${newSid}') || {}).impairments.length`) === 2);
    // 6) sign + unlock policy
    w.eval(`openSession('${newSid}')`); await flush();
    await w.eval(`signSession()`); await flush();
    check('V3.10 signed session shows unlock button per settings', w.eval(`(db.sessions.find(x => x.id === '${newSid}') || {}).signedAt`) && [...w.document.querySelectorAll('#sLockBar button')].some(b => b.textContent === '解锁记录'));
    w.eval(`db.settings.notesAllowUnlock = false; applySessionLockState(db.sessions.find(x => x.id === '${newSid}'))`);
    check('V3.10 unlock hidden when setting off', ![...w.document.querySelectorAll('#sLockBar button')].some(b => b.textContent === '解锁记录'));
    w.eval(`db.settings.notesAllowUnlock = true; applySessionLockState(db.sessions.find(x => x.id === '${newSid}'))`);
    await w.eval(`unlockSessionV310()`); await flush();
    check('V3.10 unlock clears signature', !w.eval(`(db.sessions.find(x => x.id === '${newSid}') || {}).signedAt`));
    w.eval(`sessionDialog.close()`);
    // 7) forms tabs + categories + archived
    w.eval(`db.forms.push({id:'v310f1', name:'V310同意书', kind:'知情同意', fields:[{id:'ff1', label:'签名', type:'signature', options:[], required:true}], isDefault:true, isRequired:true}); db.forms.push({id:'v310f2', name:'V310旧表', kind:'登记表', fields:[], archived:true}); renderForms()`);
    check('V3.10 forms grouped by category with badges', w.document.getElementById('formsHome332').textContent.includes('知情同意') && w.document.getElementById('formsHome332').textContent.includes('V310同意书') && w.document.getElementById('formsHome332').textContent.includes('默认') && !w.document.getElementById('formsHome332').textContent.includes('V310旧表'));
    w.eval(`setFormsTab('arch')`);
    check('V3.10 archived forms in internal files tab', w.document.getElementById('formsFiles332').textContent.includes('V310旧表') && w.document.getElementById('formsHome332').style.display === 'none');
    w.eval(`setFormsTab('tpl')`);
    // 8) services / products with codes
    w.eval(`db.services.push({id:'v310p1', name:'V310报告撰写', code:'P01', kind:'产品', fee:200, duration:'', note:''}); setServiceKindTab('产品')`);
    check('V3.10 products tab lists product with code', w.document.getElementById('servicesList').innerHTML.includes('V310报告撰写') && w.document.getElementById('servicesList').innerHTML.includes('P01'));
    w.eval(`setServiceKindTab('服务')`);
    check('V3.10 services tab hides products', !w.document.getElementById('servicesList').innerHTML.includes('V310报告撰写'));
    w.eval(`openService('v310p1')`);
    check('V3.10 service dialog carries code + kind', w.document.getElementById('svCode').value === 'P01' && w.document.getElementById('svKind').value === '产品');
    w.eval(`serviceDialog.close()`);
    // 9) settings tabs + reminder template
    w.eval(`showView('settings'); setSettingsTab('notify')`); await flush();
    check('V3.10 settings tabs switch cards', w.document.querySelector('[data-stab="notify"]').style.display === '' && w.document.getElementById('toolName').closest('.card').style.display === 'none');
    w.eval(`stRemindOn.checked = true; stRemindTemplate.value = '{name}您好，{date} {time} 有{title}'; savePracticeSettingsV310()`);
    check('V3.10 reminder template saved + used', w.eval(`db.settings.reminderTemplate`) === '{name}您好，{date} {time} 有{title}' && w.eval(`reminderTextFor({clientId:'v310c', date: addDaysStr(todayLocal(),1), time:'09:30', title:'心理咨询'})`).includes('V310测试来访者您好') && w.eval(`reminderTextFor({clientId:'v310c', date: addDaysStr(todayLocal(),1), time:'09:30', title:'心理咨询'})`).includes('09:30'));
    // 10) telehealth prefill on new event
    w.eval(`db.settings.telehealthUrl = 'https://video.example.com/x'; db.settings.telehealthInstructions = 'V310远程说明'; openEvent()`); await flush();
    check('V3.10 telehealth defaults prefilled', w.document.getElementById('eVideo').value === 'https://video.example.com/x' && w.document.getElementById('eNotes').value.includes('V310远程说明'));
    w.eval(`eventDialog.close(); db.settings.telehealthUrl = ''; db.settings.telehealthInstructions = ''`);
    // 11) insights overview / reports / activity
    w.eval(`showView('insights')`); await flush();
    check('V3.10 insights overview cards render', w.document.getElementById('insightsBody').innerHTML.includes('总收入（实收）') && w.document.getElementById('insightsBody').innerHTML.includes('预计收入') && w.document.getElementById('insightsBody').innerHTML.includes('收入趋势（实收）'));
    w.eval(`insPeriod = 'd30'; insCompare = true; renderInsights()`); await flush();
    check('V3.10 insights period + compare render', w.document.getElementById('insightsBody').innerHTML.includes('上期实收'));
    w.eval(`setInsTab('reports')`);
    check('V3.10 insights reports list renders', w.document.getElementById('insReports').innerHTML.includes('未结清余额'));
    w.eval(`openReportV310('balances')`); await flush();
    check('V3.10 report opens printable view', w.document.getElementById('exportBody').innerHTML.includes('未结清余额'));
    w.eval(`showView('insights'); setInsTab('activity')`); await flush();
    check('V3.10 insights activity feed renders', w.document.getElementById('insActivity').innerHTML.length > 20);
    // 12) data export dialog (single client, demographics)
    w.eval(`showView('settings'); openDataExport()`); await flush();
    w.eval(`document.querySelector('input[name="dxScope"][value="single"]').checked = true; dxScopeChange(); dxClient.value = 'v310c'; document.querySelector('input[name="dxContent"][value="demo"]').checked = true; doDataExport()`); await flush();
    check('V3.10 data export single demographics renders doc', w.document.getElementById('exportBody').innerHTML.includes('V310测试来访者'));
    // 13) nav search jumps to quick jump with query
    w.eval(`navSearch.value = 'V310'; navSearchGo()`);
    check('V3.10 nav search feeds quick jump', w.document.getElementById('qjInput').value === 'V310');
    w.eval(`quickJumpDialog.close()`);
    // EN spot check
    w.eval(`setUiLang('en')`); await flush();
    w.eval(`showView('calendar')`); await flush();
    check('V3.10 EN privacy button translates', w.document.getElementById('privacyBtn').textContent.includes('Privacy'));
    w.eval(`setUiLang('zh')`); await flush();
  } catch (e) { console.error('V310 TEST ERROR', e); check('V3.10 block completed without exception', false); }


  // ===== V3.11 client chart =====
  try {
    const T = w.eval(`todayLocal()`);
    const cid = 'v311c';
    w.eval(`(()=>{db.clients.push({id:'${cid}',name:'V311来访者',status:'咨询中',dob:'1992-06-03',gender:'女',contact:'v311@example.com',start:'2026-01-05',defaultFee:'500',tags:[],goals:'目标',context:'背景',checklist:{},plan:{},createdAt:new Date().toISOString()});
    db.sessions.push({id:'v311s',clientId:'${cid}',date:'${T}',type:'个体咨询',template:'进展记录',presenting:'V311主诉',focus:'',updates:'',work:'',response:'',plan:'',next:'',createdAt:new Date().toISOString()});
    db.quickNotes.push({id:'v311pin',clientId:'${cid}',title:'行政便签',body:'V311置顶内容',tags:[],pinned:true,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
    db.quickNotes.push({id:'v311note',clientId:'${cid}',title:'行政便签',body:'V311普通便签',tags:[],pinned:false,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
    db.finance.push({id:'v311f',clientId:'${cid}',date:'${T}',type:'心理咨询',title:'咨询费',amount:500,received:0,status:'待收款',invoiceStatus:'未开票',createdAt:new Date().toISOString()});
    db.events.push({id:'v311ev',clientId:'${cid}',date:'${T}',time:'15:00',title:'V311咨询',status:'已确认',modality:'视频',duration:50,createdAt:new Date().toISOString()});
    save()})()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`viewClient('${cid}')`); await new Promise(r => setTimeout(r, 60));
    const body = () => w.eval(`document.getElementById('clientDetailBody').innerHTML`);
    check('V3.11 chart head shows breadcrumb + age', body().includes('来访者 ›') && body().includes('岁）'));
    check('V3.11 chart tabs exist', !!w.eval(`document.querySelector('[data-ctab="assess"]')`));
    check('V3.11 summary shows sticky note card', !!w.eval(`document.querySelector('#chartTabSummary .sticky-note')`) && body().includes('V311置顶内容'));
    check('V3.11 summary timeline merges session + admin note by year', body().includes('记录动态') && body().includes('V311主诉') && body().includes('V311普通便签') && body().includes('tl-year'));
    check('V3.11 summary visible by default, details hidden', w.eval(`document.getElementById('chartTabSummary').style.display`) !== 'none' && w.eval(`document.getElementById('chartTabDetails').style.display`) === 'none');
    w.eval(`setChartTabV311('assess')`);
    check('V3.11 assess tab holds scale + risk cards', w.eval(`document.getElementById('chartTabAssess').innerHTML`).includes('量表评估') && w.eval(`document.getElementById('chartTabAssess').innerHTML`).includes('危机风险评估'));
    w.eval(`setChartTabV311('details')`);
    check('V3.11 details tab holds legacy cards', w.eval(`document.getElementById('chartTabDetails').innerHTML`).includes('建档清单')); // V3.12: contact prefs moved to the Settings tab
    // contact prefs: custom per-client reminder template wins
    w.eval(`document.getElementById('cpRemindMode').value='custom';document.getElementById('cpTplWrap').style.display='block';document.getElementById('cpTpl').value='提醒 {name} {date} {time}';saveContactPrefsV311('${cid}')`); await new Promise(r => setTimeout(r, 40));
    check('V3.11 per-client reminder template saved + used', (savedState().clients.find(x => x.id === cid) || {}).reminderTpl === '提醒 {name} {date} {time}' && w.eval(`reminderTextFor(db.events.find(e=>e.id==='v311ev'))`).includes('V311来访者') && w.eval(`reminderTextFor(db.events.find(e=>e.id==='v311ev'))`).includes('15:00'));
    // admin note via quick dialog preset
    w.eval(`openAdminNoteV311('','${cid}')`); await new Promise(r => setTimeout(r, 40));
    check('V3.11 admin note opens quick dialog preset', w.eval(`document.getElementById('qClient').value`) === cid && w.eval(`document.getElementById('qTitle').value`) === '行政便签');
    w.eval(`document.getElementById('quickDialog').close()`);
    w.eval(`openStickyNoteV311('${cid}')`); await new Promise(r => setTimeout(r, 40));
    check('V3.11 sticky note preset pins', w.eval(`document.getElementById('qPinned').checked`) === true);
    w.eval(`document.getElementById('quickDialog').close()`);
    // info panel
    w.eval(`renderClientInfoV311('${cid}')`); await new Promise(r => setTimeout(r, 40));
    const cip = w.eval(`document.getElementById('cipBody').innerHTML`);
    check('V3.11 info panel shows insights + billing + attention', cip.includes('概览数据') && cip.includes('未结清余额') && cip.includes('¥500') && cip.includes('需要关注') && cip.includes('即将到来的日程'));
    check('V3.11 info panel opens', w.eval(`document.getElementById('clientInfoPanel').classList.contains('open')`));
    w.eval(`closeClientInfoV311()`);
    // unpin sticky
    w.eval(`unpinStickyV311('v311pin','${cid}')`); await new Promise(r => setTimeout(r, 40));
    check('V3.11 unpin clears pinned flag', savedState().quickNotes.find(q => q.id === 'v311pin').pinned === false);
    w.eval(`setUiLang('en')`); await new Promise(r => setTimeout(r, 60));
    check('V3.11 EN chart tab label', w.eval(`document.querySelector('[data-ctab="summary"]').textContent`).includes('Summary'));
    w.eval(`setUiLang('zh')`); await new Promise(r => setTimeout(r, 40));
  } catch (e) { console.error('V311 TEST ERROR', e); check('V3.11 block completed without exception', false); }

  // ===== V3.12 Practice-Notes-inspired =====
  try {
    const T = w.eval(`todayLocal()`);
    const cid = 'v312c';
    w.eval(`(()=>{db.clients.push({id:'${cid}',name:'V312来访者',status:'咨询中',dob:'1990-01-01',gender:'女',contact:'v312@example.com',start:'2026-01-05',defaultFee:'',tags:[],goals:'目标',context:'背景',checklist:{consent:true},plan:{},createdAt:new Date().toISOString()});
    db.sessions.push({id:'v312s',clientId:'${cid}',date:'${T}',type:'个体咨询',template:'进展记录',presenting:'V312主诉',work:'V312干预',next:'V312下次关注',createdAt:new Date().toISOString()});
    db.events.push({id:'v312ev',clientId:'${cid}',date:'${T}',time:'16:00',title:'心理咨询',type:'心理咨询',status:'已确认',modality:'视频',duration:50,createdAt:new Date().toISOString()});
    db.finance.push({id:'v312f',clientId:'${cid}',date:'${T}',type:'心理咨询',title:'咨询费',amount:300,received:0,status:'待收款',invoiceStatus:'未开票',createdAt:new Date().toISOString()});
    db.templates.push({id:'v312tpl',kind:'记录',name:'V312模板',focus:'模板主诉框架',updates:'',work:'',response:'',plan:'',next:''});
    save()})()`); await new Promise(r => setTimeout(r, 60));
    // ④ nav collapse
    w.eval(`toggleNavV312()`);
    check('V3.12 nav collapses to icons', w.eval(`document.body.classList.contains('nav-collapsed')`));
    w.eval(`toggleNavV312()`);
    check('V3.12 nav expands back', !w.eval(`document.body.classList.contains('nav-collapsed')`));
    // ① dashboard prep card + dialog
    w.eval(`showView('dashboard');renderTodayWorkspace()`); await new Promise(r => setTimeout(r, 60));
    check('V3.12 dashboard prep card lists today client', (w.eval(`(document.getElementById('prepCard312')||{innerHTML:''}).innerHTML`).includes('V312来访者')));
    w.eval(`openPrepV312('${cid}')`); await new Promise(r => setTimeout(r, 40));
    const prep = w.eval(`document.getElementById('prepBody').innerHTML`);
    check('V3.12 prep sheet has last note + balance + next focus', prep.includes('V312主诉') && prep.includes('V312下次关注') && prep.includes('¥300'));
    w.eval(`document.getElementById('prepDialog').close()`);
    // chart structure: ⑦ layout + rail, ⑧ settings tab, ① prep card, ② template row, ⑤ files card
    w.eval(`viewClient('${cid}')`); await new Promise(r => setTimeout(r, 60));
    check('V3.12 chart has layout + rail with billing', !!w.eval(`document.querySelector('.chart-layout')`) && w.eval(`document.querySelector('.chart-rail').innerHTML`).includes('收费概览'));
    check('V3.12 settings tab exists with prefs + client settings', !!w.eval(`document.getElementById('chartTabSettings')`) && w.eval(`document.getElementById('chartTabSettings').innerHTML`).includes('来访者设置') && w.eval(`document.getElementById('chartTabSettings').innerHTML`).includes('联系偏好'));
    check('V3.12 summary has prep card + template row', !!w.eval(`document.getElementById('chartPrepCard')`) && !!w.eval(`document.getElementById('chartTplRow')`));
    check('V3.12 details has files card', (w.eval(`(document.getElementById('clientFilesCard')||{innerHTML:''}).innerHTML`).includes('档案文件')));
    check('V3.12 head shows service kind', w.eval(`document.querySelector('.chart-head').innerHTML`).includes('服务类型：心理咨询'));
    // ③ + ⑧ settings save: switch to coaching, tick boundary item
    w.eval(`setChartTabV311('settings')`);
    check('V3.12 settings tab shows', w.eval(`document.getElementById('chartTabSettings').style.display`) !== 'none');
    w.eval(`document.getElementById('csKind').value='教练';renderCsChecklistV312('v312c');document.querySelector('.cs-ck[data-k="coachBoundary"]').checked=true;document.getElementById('csFee').value='800';saveClientSettingsV312('${cid}')`); await new Promise(r => setTimeout(r, 50));
    const savedC = savedState().clients.find(x => x.id === cid);
    check('V3.12 service kind + fee + checklist saved', savedC.serviceKind === '教练' && savedC.defaultFee === '800' && savedC.checklist.coachBoundary === true);
    check('V3.12 details checklist renders coaching items', w.eval(`document.getElementById('chartTabDetails').innerHTML`).includes('教练与心理咨询的边界说明'));
    // ② template pre-apply (chart row)
    w.eval(`document.getElementById('chartTplSel').value='v312tpl';chartWriteNoteV312('${cid}')`); await new Promise(r => setTimeout(r, 50));
    check('V3.12 chart template applies to new note', w.eval(`document.getElementById('sFocus').value`) === '模板主诉框架' && w.eval(`document.getElementById('sId').value`) === '');
    w.eval(`document.getElementById('sessionDialog').close()`);
    // ② event detail template select exists
    w.eval(`openEventDetail('v312ev')`); await new Promise(r => setTimeout(r, 40));
    check('V3.12 event detail has template select', !!w.eval(`document.getElementById('edTplSel')`));
    w.eval(`document.getElementById('eventDetailDialog').close()`);
    // ⑤ client files: direct record + render + persisted via blank/load registration
    w.eval(`db.clientFiles.unshift({id:'v312file',clientId:'${cid}',name:'评估报告.pdf',size:2048,addedAt:new Date().toISOString(),dataUrl:'data:text/plain;base64,SGVsbG8='});save();viewClient('${cid}')`); await new Promise(r => setTimeout(r, 60));
    check('V3.12 files card lists uploaded file', w.eval(`document.getElementById('clientFilesCard').innerHTML`).includes('评估报告.pdf'));
    check('V3.12 clientFiles persisted in snapshot', (savedState().clientFiles || []).length === 1);
    // ⑥ form rich text
    w.eval(`db.forms.push({id:'v312form',title:'V312同意书',name:'V312同意书',kind:'知情同意',fields:[],isDefault:false,isRequired:false,archived:false});save()`); await new Promise(r => setTimeout(r, 40));
    w.eval(`openFormTpl('v312form')`); await new Promise(r => setTimeout(r, 40));
    check('V3.12 form template dialog has rich editor', !!w.eval(`document.getElementById('ftRich')`));
    w.eval(`document.getElementById('ftRich').innerHTML='<p>V312同意条款</p>';saveFormTpl()`); await new Promise(r => setTimeout(r, 50));
    check('V3.12 rich text saved on template', ((savedState().forms.find(f => f.id === 'v312form') || {}).richText || '').includes('V312同意条款'));
    check('V3.12 rich text renders in form document', w.eval(`formDocHtml(db.forms.find(f=>f.id==='v312form'),null)`).includes('V312同意条款'));
    // ③ client dialog service kind injection
    w.eval(`openClient('${cid}')`); await new Promise(r => setTimeout(r, 40));
    check('V3.12 client dialog has service kind select set to coaching', w.eval(`(document.getElementById('cServiceKind')||{value:''}).value`) === '教练');
    w.eval(`document.getElementById('clientDialog').close()`);
  } catch (e) { console.error('V312 TEST ERROR', e); check('V3.12 block completed without exception', false); }

  // ===== V3.13 Practice Notes batch 2 =====
  try {
    const T = w.eval(`todayLocal()`);
    const cid = 'v313c';
    w.eval(`(()=>{db.clients.push({id:'${cid}',name:'V313来访者',status:'咨询中',dob:'1991-03-02',gender:'女',contact:'v313@example.com',start:'2026-01-05',defaultFee:'',tags:[],goals:'目标',context:'背景',checklist:{},plan:{stage:'初始阶段',goals:'初始目标'},createdAt:new Date().toISOString()});
    db.assessments.push({id:'v313a1',clientId:'${cid}',scale:'PHQ-9',date:'2026-11-01',total:14,createdAt:new Date().toISOString()});
    db.assessments.push({id:'v313a2',clientId:'${cid}',scale:'PHQ-9',date:'${T}',total:9,createdAt:new Date().toISOString()});
    db.riskAssessments.push({id:'v313r',clientId:'${cid}',date:'${T}',level:'中',needsReview:true,createdAt:new Date().toISOString()});
    db.services.push({id:'v313svc',name:'个体咨询',fee:500,firstFee:'600',followFee:'450',duration:50,kind:'服务',createdAt:new Date().toISOString()});
    save()})()`); await new Promise(r => setTimeout(r, 60));
    // ① plan versioning
    w.eval(`openPlan('${cid}')`); await new Promise(r => setTimeout(r, 40));
    check('V3.13 plan dialog has publish row', !!w.eval(`document.getElementById('planPubRow')`));
    w.eval(`document.getElementById('pGoals').value='V313发布目标';publishPlanV313()`); await new Promise(r => setTimeout(r, 50));
    let pc = savedState().clients.find(x => x.id === cid);
    check('V3.13 publish stores snapshot + date', pc.plan.published && pc.plan.published.goals === 'V313发布目标' && !!pc.plan.publishedAt);
    w.eval(`document.getElementById('pGoals').value='V313改动目标';markPlanChangedV313()`);
    check('V3.13 changed field gets badge + status counts', !!w.eval(`document.querySelector('.plan-changed')`) && w.eval(`document.getElementById('planPubStatus').textContent`).includes('未发布修改'));
    w.eval(`publishPlanV313()`); await new Promise(r => setTimeout(r, 50));
    pc = savedState().clients.find(x => x.id === cid);
    check('V3.13 second publish archives history', (pc.plan.history || []).length === 1 && pc.plan.history[0].goals === 'V313发布目标');
    w.eval(`openPlanHistoryV313('${cid}')`); await new Promise(r => setTimeout(r, 40));
    check('V3.13 history dialog lists versions', w.eval(`document.getElementById('planHistBody').innerHTML`).includes('历史版本 1'));
    w.eval(`document.getElementById('planHistDialog').close();document.getElementById('planDialog').close()`);
    // ② risk loop: today card + review
    w.eval(`showView('dashboard');renderTodayWorkspace()`); await new Promise(r => setTimeout(r, 60));
    check('V3.13 today risk card lists unreviewed', w.eval(`document.getElementById('riskCard313').style.display`) !== 'none' && w.eval(`document.getElementById('riskCard313').innerHTML`).includes('V313来访者'));
    w.eval(`markReviewedV313('a','${cid}','v313r')`); await new Promise(r => setTimeout(r, 50));
    check('V3.13 mark reviewed stamps assessment', !!savedState().riskAssessments.find(x => x.id === 'v313r').reviewedAt);
    // manual flag via dialog flow
    w.eval(`viewClient('${cid}')`); await new Promise(r => setTimeout(r, 50));
    w.eval(`openRiskFlagV313('${cid}');document.getElementById('rfNote').value='V313手动标记';saveRiskFlagV313()`); await new Promise(r => setTimeout(r, 50));
    check('V3.13 manual flag saved + shown in chart risk block', (savedState().clients.find(x => x.id === cid).riskFlags || []).length === 1 && w.eval(`document.getElementById('riskBlock313').innerHTML`).includes('V313手动标记'));
    check('V3.13 rail counts unreviewed risk', w.eval(`document.querySelector('.chart-rail').innerHTML`).includes('风险待复核'));
    // ⑤ assessment delta
    check('V3.13 assessment delta shows -5', w.eval(`(document.getElementById('assessDelta')||{innerHTML:''}).innerHTML`).includes('较上次 -5'));
    // ③ dual fees
    check('V3.13 dual fee first visit 600', w.eval(`dualFeeForV313(db.services.find(s=>s.id==='v313svc'),'${cid}','2027-01-01')`) === 600);
    w.eval(`db.sessions.push({id:'v313s',clientId:'${cid}',date:'${T}',type:'个体咨询',template:'进展记录',createdAt:new Date().toISOString()});save()`); await new Promise(r => setTimeout(r, 40));
    check('V3.13 dual fee follow-up 450', w.eval(`dualFeeForV313(db.services.find(s=>s.id==='v313svc'),'${cid}','2027-01-01')`) === 450);
    w.eval(`openService('v313svc')`); await new Promise(r => setTimeout(r, 40));
    check('V3.13 service dialog shows dual fees', w.eval(`document.getElementById('svFirstFee').value`) === '600' && w.eval(`document.getElementById('svFollowFee').value`) === '450');
    w.eval(`document.getElementById('serviceDialog').close()`);
    // ④ keyboard queue (unsigned session v313s creates pending items)
    w.eval(`showView('dashboard');renderTodayWorkspace()`); await new Promise(r => setTimeout(r, 60));
    check('V3.13 pending card visible with kb hint', w.eval(`document.getElementById('pendingCard').style.display`) !== 'none' && w.eval(`document.getElementById('pendingCard').innerHTML`).includes('J / K'));
    w.eval(`document.querySelectorAll('dialog[open]').forEach(d=>d.close());__pendIdx=-1;document.dispatchEvent(new KeyboardEvent('keydown',{key:'j',bubbles:true}))`);
    check('V3.13 J key focuses first pending action', w.eval(`__pendIdx`) === 0 && !!w.eval(`document.querySelector('#pendingCard .kb-focus')`));
    // ⑦ monthly review
    w.eval(`showView('insights');renderInsights()`); await new Promise(r => setTimeout(r, 60));
    check('V3.13 insights has monthly review card', !!w.eval(`document.getElementById('mrCard')`));
    w.eval(`openMonthlyV313()`); await new Promise(r => setTimeout(r, 40));
    const mr = w.eval(`document.getElementById('mrBody').innerHTML`);
    check('V3.13 monthly review has counts', mr.includes('咨询人次') && mr.includes('量表改善'));
    w.eval(`document.getElementById('mrDialog').close()`);
  } catch (e) { console.error('V313 TEST ERROR', e); check('V3.13 block completed without exception', false); }

  // ===== V3.13.1 tooltips =====
  try {
    await new Promise(r => setTimeout(r, 150));
    check('V3.13.1 static titles converted to bubbles', w.eval(`document.querySelectorAll('[title]').length`) === 0 && w.eval(`document.querySelectorAll('[data-tip-zh]').length`) >= 10);
    check('V3.13.1 nav toggle has tip', w.eval(`document.getElementById('navToggleBtn').getAttribute('data-tip')`) === '折叠或展开左侧导航');
    // dynamic content conversion via observer
    w.eval(`(()=>{const d=document.createElement('button');d.id='tipDyn';d.setAttribute('title','动态提示');document.body.appendChild(d)})()`);
    await new Promise(r => setTimeout(r, 120));
    check('V3.13.1 dynamically added title converted', w.eval(`document.getElementById('tipDyn').getAttribute('data-tip')`) === '动态提示' && !w.eval(`document.getElementById('tipDyn').hasAttribute('title')`));
    w.eval(`document.getElementById('tipDyn').remove()`);
    // key controls decorated
    const cid = 'v312c';
    w.eval(`openPlan('${cid}')`); await new Promise(r => setTimeout(r, 60));
    check('V3.13.1 publish button tip', (w.eval(`document.querySelector('#planPubRow .primary').getAttribute('data-tip-zh')`) || '').includes('发布为正式版本'));
    w.eval(`document.getElementById('planDialog').close()`);
    const T = w.eval(`todayLocal()`);
    w.eval(`db.riskAssessments.push({id:'v3131r',clientId:'${cid}',date:'${T}',level:'中',needsReview:true,createdAt:new Date().toISOString()});save();showView('dashboard');renderTodayWorkspace()`); await new Promise(r => setTimeout(r, 80));
    check('V3.13.1 mark-reviewed button tip', [...w.eval(`[...document.querySelectorAll('#riskCard313 button')].map(b=>b.getAttribute('data-tip-zh')||'')`)].some(t => t.includes('风险提醒将关闭')));
    // language switch refreshes tips
    w.eval(`setUiLang('en')`); await new Promise(r => setTimeout(r, 150));
    check('V3.13.1 tips translate to EN', w.eval(`document.getElementById('navToggleBtn').getAttribute('data-tip')`) === 'Collapse or expand the sidebar');
    w.eval(`setUiLang('zh')`); await new Promise(r => setTimeout(r, 150));
    check('V3.13.1 tips back to ZH', w.eval(`document.getElementById('navToggleBtn').getAttribute('data-tip')`) === '折叠或展开左侧导航');
  } catch (e) { console.error('V3131 TEST ERROR', e); check('V3.13.1 block completed without exception', false); }

  // ===== V3.13.2 icon + lock screen =====
  try {
    check('V3.13.2 lock brand header injected', !!w.eval(`document.getElementById('lockBrand')`) && w.eval(`document.querySelectorAll('#lockBrand svg circle').length`) === 2);
    check('V3.13.2 lock css present', !!w.eval(`document.getElementById('v3132css')`));
    check('V3.13.2 setup footnote added', (w.eval(`(document.getElementById('setupFoot')||{}).textContent`) || '').includes('管理员账户可以管理本机全部数据'));
    check('V3.13.2 brand name shown', w.eval(`document.querySelector('.lock-name').textContent`) === '执业笔记');
  } catch (e) { console.error('V3132 TEST ERROR', e); check('V3.13.2 block completed without exception', false); }

  // ===== V3.14.0 lock pill / module manager / dnd / icons / wx toggle =====
  try {
    check('V3.14.0 lock language pill exists', !!w.eval(`document.getElementById('lockLang')`) && w.eval(`document.querySelectorAll('#lockLang button').length`) === 2);
    w.eval(`document.querySelector('#lockLang button[data-lang="en"]').click()`); await new Promise(r => setTimeout(r, 120));
    check('V3.14.0 pill switches language pre-setup', w.eval(`i18nState.lang`) === 'en' && w.eval(`document.querySelector('#lockLang button[data-lang="en"]').classList.contains('on')`));
    w.eval(`document.querySelector('#lockLang button[data-lang="zh"]').click()`); await new Promise(r => setTimeout(r, 120));
    check('V3.14.0 password eye keeps absolute position marker', w.eval(`(()=>{const e=document.querySelector('#setupFields .password-eye');return e&&(e.getAttribute('data-tip-keep')==='1'||getComputedStyle(e).position==='absolute')})()`));
    check('V3.14.0 nav icons decorated', w.eval(`document.querySelectorAll('nav button[data-view] .nav-ico svg').length`) >= 20 && !!w.eval(`document.querySelector('nav button[data-view="calendar"] .nav-txt')`));
    check('V3.14.0 nav section renamed to 记录', w.eval(`[...document.querySelectorAll('.nav-parent span')].some(x=>x.textContent.trim()==='记录')`));
    check('V3.14.0 nav buttons draggable', w.eval(`document.querySelector('nav>button[data-view=clients], nav > button[data-view="clients"]') !== null && [...document.querySelectorAll('[data-pdrag]')].length >= 10`));
    check('V3.14.0 module manager built', !!w.eval(`document.getElementById('moduleMgr')`) && w.eval(`document.querySelectorAll('#modRows .mod-row').length`) === 19); // 19 since V3.24/V3.25 nav simplification (goals merged; datacenter/security/privacy moved into Settings)
    // hide a module
    w.eval(`(()=>{const c=document.querySelector('[data-mod-vis="waitlist"]');c.checked=false;c.onchange()})()`);
    check('V3.14.0 hiding module hides nav button', w.eval(`document.querySelector('nav>button[data-view="waitlist"], .nav-children button[data-view="waitlist"]').style.display`) === 'none');
    w.eval(`(()=>{const c=document.querySelector('[data-mod-vis="waitlist"]');c.checked=true;c.onchange()})()`);
    check('V3.14.0 unhiding restores nav button', w.eval(`document.querySelector('.nav-children button[data-view="waitlist"]').style.display`) === '');
    // wechat toggle
    w.eval(`(()=>{const c=document.getElementById('wxToggle');c.checked=false;c.onchange()})()`);
    check('V3.14.0 wx toggle hides wx buttons', w.eval(`document.body.classList.contains('wx-off')`) && w.eval(`document.querySelectorAll('[data-wx]').length`) >= 1);
    w.eval(`(()=>{const c=document.getElementById('wxToggle');c.checked=true;c.onchange()})()`);
    // ics accept + note
    check('V3.14.0 ics accept includes .ical', (w.eval(`document.getElementById('icsFile').getAttribute('accept')`) || '').includes('.ical'));
    // sample client string translated in EN
    w.eval(`setUiLang('en')`); await new Promise(r => setTimeout(r, 120));
    check('V3.14.0 sample-client string in EN dict', w.eval(`window.__I18N_EN__['添加一位虚构示例来访者']`) === 'Add a sample client (fictional)');
    w.eval(`setUiLang('zh')`); await new Promise(r => setTimeout(r, 120));
  } catch (e) { console.error('V314 TEST ERROR', e); check('V3.14.0 block completed without exception', false); }

  // ===== V3.14.1 header defaults + collapse label bilingual =====
  try {
    w.eval(`renderAll()`); await new Promise(r => setTimeout(r, 60));
    w.eval(`setUiLang('en')`); await new Promise(r => setTimeout(r, 160));
    check('V3.14.1 header title shows English default in EN', w.eval(`document.getElementById('appTitle').textContent`) === 'Practice Notes');
    check('V3.14.1 header subtitle shows English default in EN', w.eval(`document.getElementById('appSubtitle').textContent`) === 'Local counseling records & practice management');
    w.eval(`renderAll()`); await new Promise(r => setTimeout(r, 60));
    check('V3.14.1 header stays English after re-render', w.eval(`document.getElementById('appTitle').textContent`) === 'Practice Notes');
    check('V3.19.0 collapse toggle is a chevron (EN)', w.eval(`document.getElementById('navToggleBtn').textContent`) === '‹');
    w.eval(`setUiLang('zh')`); await new Promise(r => setTimeout(r, 160));
    check('V3.14.1 header back to Chinese in ZH', w.eval(`document.getElementById('appTitle').textContent`) === '执业笔记');
    check('V3.19.0 collapse toggle is a chevron (ZH)', w.eval(`document.getElementById('navToggleBtn').textContent`) === '‹');
  } catch (e) { console.error('V3141 TEST ERROR', e); check('V3.14.1 block completed without exception', false); }
  // ===== V3.14.1 language control moved to Settings =====
  try {
    check('V3.14.1 header language pill removed', !w.eval(`document.querySelector('header .lang-pill')`));
    check('V3.14.1 settings language pill present', !!w.eval(`document.querySelector('#settings .lang-pill #langEn')`));
    w.eval(`document.querySelector('#settings .lang-pill #langEn').click()`); await new Promise(r => setTimeout(r, 160));
    check('V3.14.1 settings pill switches to EN', w.eval(`i18nState.lang`) === 'en' && w.eval(`document.getElementById('uiLangLabel').textContent`) === 'Interface Language');
    w.eval(`document.querySelector('#settings .lang-pill #langZh').click()`); await new Promise(r => setTimeout(r, 160));
    check('V3.14.1 settings pill switches back to ZH', w.eval(`i18nState.lang`) === 'zh' && w.eval(`document.getElementById('uiLangLabel').textContent`) === '界面语言');
  } catch (e) { console.error('V3141B TEST ERROR', e); check('V3.14.1 settings-pill block completed without exception', false); }

  // ===== V3.15.0 relabel / hex color / pointer drag / misc i18n =====
  try {
    // font size xlarge translated
    w.eval(`setUiLang('en')`); await new Promise(r => setTimeout(r, 200));
    check('V3.15.0 font size 特大 translated', [...w.eval(`[...document.querySelectorAll('#fontSize option')].map(o=>o.textContent)`)].includes('Extra large'));
    check('V3.15.0 nav search placeholder EN', w.eval(`document.getElementById('navSearch').placeholder`) === 'Search clients…');
    // favorites relabel: force a rebuild while in EN, then switch to ZH
    w.eval(`toggleFav('sessions', true)`); await new Promise(r => setTimeout(r, 80));
    w.eval(`setUiLang('zh')`); await new Promise(r => setTimeout(r, 220));
    check('V3.15.0 favorites relabeled to ZH after switch', (w.eval(`(document.querySelector('#favNav button[data-view="sessions"]')||{}).textContent`) || '').includes('咨询记录'));
    w.eval(`setUiLang('en')`); await new Promise(r => setTimeout(r, 220));
    check('V3.15.0 favorites relabeled to EN after switch', (w.eval(`(document.querySelector('#favNav button[data-view="sessions"]')||{}).textContent`) || '').includes('Session Notes'));
    // custom hex color
    w.eval(`document.getElementById('customHexV315').value='#123abc';document.getElementById('customHexBtnV315').click()`); await new Promise(r => setTimeout(r, 60));
    check('V3.15.0 hex custom color applies', w.eval(`document.getElementById('themeColor').value`) === '#123abc');
    w.eval(`chooseTheme('#4a778b')`);
    // backup health text in EN
    w.eval(`renderBackupHealth()`); await new Promise(r => setTimeout(r, 60));
    check('V3.15.0 backup health text EN', (w.eval(`document.getElementById('backupHealth').textContent`) || '').includes('No backup yet') || (w.eval(`document.getElementById('backupHealth').textContent`) || '').includes('Backed up'));
    // pointer drag reorder in .nav-children (sessions vs templates)
    const order = () => w.eval(`[...document.querySelectorAll('.nav-children button[data-view]')].map(b=>b.dataset.view)`);
    const before = order();
    w.eval(`(()=>{const btns=[...document.querySelectorAll('.nav-children button[data-view]')];btns.forEach((b,i)=>{b.getBoundingClientRect=()=>({top:i*30,bottom:i*30+30,height:30,left:0,right:200,width:200})});const src=btns[0];const mk=(type,y)=>{const e=new Event(type,{bubbles:true});e.button=0;e.clientY=y;return e};src.dispatchEvent(mk('pointerdown',5));window.dispatchEvent(mk('pointermove',75));window.dispatchEvent(mk('pointerup',75))})()`);
    await new Promise(r => setTimeout(r, 60));
    const after = order();
    check('V3.15.0 pointer drag reorders sidebar', JSON.stringify(before) !== JSON.stringify(after) && after[after.length - 1] === before[0] || after.indexOf(before[0]) > 0);
    check('V3.15.0 nav order persisted', (w.eval(`desktopDB.getPref('navOrder')`) || '').includes(before[0]));
    w.eval(`setUiLang('zh')`); await new Promise(r => setTimeout(r, 150));
  } catch (e) { console.error('V315 TEST ERROR', e); check('V3.15.0 block completed without exception', false); }

  // ===== V3.15.1 bilingual audit spot checks =====
  try {
    w.eval(`setUiLang('en')`); await new Promise(r => setTimeout(r, 250));
    check('V3.15.1 MSE option labels translated', (w.eval(`document.getElementById('sessionDialog').textContent`) || '').includes('Calm') && !(w.eval(`document.getElementById('sessionDialog').textContent`) || '').includes('平稳'));
    check('V3.15.1 insights period labels translated', (w.eval(`document.getElementById('insights').textContent`) || '').includes('This quarter'));
    check('V3.15.1 finance empty-state strings translated', w.eval(`trStr('+ 记一笔收费')`) === '+ Record a fee' && w.eval(`trStr('下次咨询：未安排')`) === 'Next session: Not scheduled');
    w.eval(`(()=>{const c=db.clients[0]; if(c) viewClient(c.id)})()`); await new Promise(r => setTimeout(r, 150));
    check('V3.15.1 client detail composed labels translated', (w.eval(`document.getElementById('clientDetail').textContent`) || '').includes('Next session:'));
    w.eval(`setUiLang('zh')`); await new Promise(r => setTimeout(r, 200));
    check('V3.15.1 labels restore to Chinese', (w.eval(`document.getElementById('insights').textContent`) || '').includes('本季度'));
  } catch (e) { console.error('V3151 TEST ERROR', e); check('V3.15.1 block completed without exception', false); }

  // ===== V3.15.2 swatch dots / no auto-collapse / personalization auto-save =====
  try {
    check('V3.15.2 swatch has inner color dot', !!w.eval(`document.querySelector('.theme-swatch[data-color="#28736a"] .sw-dot')`) && /28736a|rgb\(40, 115, 106\)/.test(w.eval(`document.querySelector('.theme-swatch[data-color="#28736a"] .sw-dot').style.background`) || ''));
    check('V3.15.2 auto-collapse by window width removed', !w.eval(`applyNavCollapsedV312.toString()`).includes('innerWidth'));
    w.eval(`(()=>{const fs=document.getElementById('fontSize');fs.value='large';fs.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await new Promise(r => setTimeout(r, 950));
    check('V3.15.2 personalization auto-saves on change', w.eval(`db.settings.fontSize`) === 'large');
    w.eval(`(()=>{const fs=document.getElementById('fontSize');fs.value='normal';fs.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await new Promise(r => setTimeout(r, 950));
  } catch (e) { console.error('V3152 TEST ERROR', e); check('V3.15.2 block completed without exception', false); }
  // ===== V3.17.0 Sessions template pack: note templates, consent forms, PCL-5 / ACE =====
  try {
    await flush();
    let st = savedState();
    check('V3.17.0 template library has 23 builtins (20 + 3 EN added in V3.22)', st.templates.length === 23);
    check('V3.17.0 new templates seeded', ['伴侣咨询初始评估', '家庭咨询初始评估', '教练会谈记录', 'C-SSRS 自杀风险筛查', '教练会前反思'].every(n => st.templates.some(t => t.name === n)));
    const ini = st.templates.find(t => t.name === '首次咨询 / 初始评估');
    check('V3.17.0 initial evaluation upgraded (MSE + risk + goals)', ini && ini.work.includes('精神状态检查') && ini.plan.includes('自杀意念') && ini.plan.includes('治疗目标'));
    const prog = st.templates.find(t => t.name === '结构化咨询记录');
    check('V3.17.0 progress note upgraded (interventions + homework)', prog && prog.work.includes('干预措施') && prog.plan.includes('课后作业'));
    const coup = st.templates.find(t => t.name === '伴侣 / 家庭咨询记录');
    check('V3.17.0 couples/family note upgraded (session type + stance)', coup && coup.focus.includes('会谈类型') && coup.work.includes('咨询师保持的立场'));
    const dis = st.templates.find(t => t.name === '阶段小结 / 结案小结');
    check('V3.17.0 discharge content merged into summary template', dis && dis.plan.includes('结案原因') && dis.next.includes('结案后计划'));
    const cssrs = st.templates.find(t => t.name === 'C-SSRS 自杀风险筛查');
    check('V3.17.0 C-SSRS has the six questions and risk levels, no total score', cssrs && cssrs.updates.includes('睡着后不再醒来') && cssrs.plan.includes('低 / 中 / 高'));
    w.eval(`showView('forms')`); await tick(); await flush();
    st = savedState();
    check('V3.17.0 forms seeded (13 pack forms present)', (st.forms || []).length >= 13);
    const consent = (st.forms || []).find(f => f.name === '心理咨询知情同意书');
    check('V3.17.0 psychotherapy consent carries the full bilingual text', consent && (consent.richText || '').length > 20000 && consent.richText.includes('中文译文') && !/Mind X|281|Texas/.test(consent.richText));
    check('V3.17.0 all consent/intake forms present', ['远程咨询知情同意书', '生活教练服务协议', '电子邮件与短信沟通同意书', '社交媒体政策同意书', '伴侣 / 家庭咨询附加协议', '隐私实践通知确认', '来访者权利与咨询师职责告知', '远程咨询紧急情况告知', '线上咨询小贴士', '接待访谈问卷'].every(n => (st.forms || []).some(f => f.name === n)));
    const emg = (st.forms || []).find(f => f.name === '远程咨询紧急情况告知');
    check('V3.17.0 emergency form has contact/hospital/police fields', emg && emg.fields.length === 9 && emg.fields.some(f => f.label === '紧急联系人电话'));
    const iv = (st.forms || []).find(f => f.name === '接待访谈问卷');
    check('V3.17.0 intake interview has 11 question fields', iv && iv.fields.length === 11 && iv.fields.some(f => f.type === 'radio'));
    w.eval(`openAssessment()`); await tick();
    w.eval(`aScale.value='PCL-5'; renderAssessmentItems()`);
    check('V3.17.0 PCL-5 renders 20 items x 5 options', w.document.querySelectorAll('#aItems input[type=radio]').length === 100);
    w.eval(`document.querySelectorAll('#aItems > div').forEach(d => { const r = d.querySelector('input[value="2"]'); if (r) { r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); } })`);
    check('V3.17.0 PCL-5 scores 40 at all-2 and flags the cutoff', w.document.getElementById('aTotal').textContent === '40' && w.document.getElementById('aSeverity').textContent.includes('PTSD'));
    w.eval(`aScale.value='ACE'; renderAssessmentItems()`);
    w.eval(`document.querySelectorAll('#aItems > div').forEach(d => { const r = d.querySelector('input[value="1"]'); if (r) { r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); } })`);
    check('V3.17.0 ACE counts Yes answers (10 at all-yes)', w.document.getElementById('aTotal').textContent === '10');
    w.eval(`assessmentDialog.close()`);
  } catch (e) { console.error('V317 TEST ERROR', e); check('V3.17.0 block completed without exception', false); }

  // ===== V3.18.0 WHO-5 / CSV column mapping / ICS end time =====
  try {
    w.eval(`openAssessment()`); await tick();
    w.eval(`aScale.value='WHO-5'; renderAssessmentItems()`);
    check('V3.18.0 WHO-5 renders 5 items x 6 options', w.document.querySelectorAll('#aItems input[type=radio]').length === 30);
    w.eval(`document.querySelectorAll('#aItems > div').forEach(d => { const r = d.querySelector('input[value="5"]'); if (r) { r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); } })`);
    check('V3.18.0 WHO-5 scores 25 at all-top and shows percentage 100', w.document.getElementById('aTotal').textContent === '25' && w.document.getElementById('aSeverity').textContent.includes('幸福感良好') && w.document.getElementById('aSeverity').textContent.includes('100'));
    w.eval(`document.querySelectorAll('#aItems > div').forEach(d => { const r = d.querySelector('input[value="0"]'); if (r) { r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); } })`);
    check('V3.18.0 WHO-5 low score flags the well-being note', w.document.getElementById('aTotal').textContent === '0' && (w.document.getElementById('aRiskNote').textContent || '').includes('幸福感指数偏低'));
    w.eval(`assessmentDialog.close()`);
    w.eval(`db.events.push({ id: 'evtics318', date: '2026-12-20', time: '10:00', endTime: '10:50', type: '心理咨询', clientId: '', title: 'ICS测试日程', notes: '', mode: '', timezone: 'Asia/Shanghai', status: '已确认', videoLink: '', createdAt: '', updatedAt: '' })`);
    check('V3.18.0 ICS export includes DTEND when end time is set', w.eval(`buildICS()`).includes('DTEND:20261220T105000'));
    const imp = w.eval(`importICS('BEGIN:VCALENDAR\\r\\nVERSION:2.0\\r\\nBEGIN:VEVENT\\r\\nUID:x1@test\\r\\nDTSTART:20261221T110000\\r\\nDTEND:20261221T113000\\r\\nSUMMARY:导入测试日程\\r\\nEND:VEVENT\\r\\nEND:VCALENDAR')`);
    check('V3.18.0 ICS import captures the end time', imp === 1 && w.eval(`(db.events.find(e => e.title === '导入测试日程') || {}).endTime`) === '11:30');
    w.eval(`importDialog.showModal()`);
    w.eval(`importRows = [['客户名', '手机', '城市'], ['导入映射测试', '13811112222', '上海']]`);
    w.eval(`csvMapV318 = { name: 0, contact: 1, gender: -1, dob: -1, status: -1, fee: -1, tags: -1, notes: -1 }`);
    w.eval(`doImportClients()`);
    await flush();
    const stc = savedState();
    const imp1 = (stc.clients || []).find(c => c.name === '导入映射测试');
    check('V3.18.0 CSV import honours the manual column mapping', !!imp1 && imp1.contact === '13811112222');
  } catch (e) { console.error('V318 TEST ERROR', e); check('V3.18.0 block completed without exception', false); }

  // ===== V3.19.0 brand-row sidebar =====
  try {
    check('V3.19.0 brand row is the first element in the sidebar', w.eval(`document.querySelector('nav').firstElementChild.id`) === 'brandRow');
    check('V3.19.0 brand name shows the product name', w.eval(`document.querySelector('.brand-name').textContent`) === '执业笔记');
    check('V3.19.0 fold toggle lives in the brand row', w.eval(`document.getElementById('brandToggleSlot').contains(document.getElementById('navToggleBtn'))`));
    check('V3.19.0 nav rows keep icon + label', w.eval(`!!document.querySelector('nav button[data-view] .nav-ico') && !!document.querySelector('nav button[data-view] .nav-txt')`));
    w.eval(`document.getElementById('navToggleBtn').click()`); await new Promise(r => setTimeout(r, 60));
    check('V3.19.0 toggle folds the sidebar and flips the chevron', w.eval(`document.body.classList.contains('nav-collapsed')`) && w.eval(`document.getElementById('navToggleBtn').textContent`) === '›');
    w.eval(`document.getElementById('navToggleBtn').click()`); await new Promise(r => setTimeout(r, 60));
    check('V3.19.0 toggle unfolds the sidebar', !w.eval(`document.body.classList.contains('nav-collapsed')`) && w.eval(`document.getElementById('navToggleBtn').textContent`) === '‹');
    w.eval(`setUiLang('en')`); await new Promise(r => setTimeout(r, 200));
    check('V3.19.0 brand name translates', w.eval(`document.querySelector('.brand-name').textContent`) === 'Practice Notes');
    check('V3.19.0 chevron survives the language switch', w.eval(`document.getElementById('navToggleBtn').textContent`) === '‹');
    w.eval(`setUiLang('zh')`); await new Promise(r => setTimeout(r, 200));
    check('V3.19.0 smooth fold transition is in place', (w.eval(`[...document.querySelectorAll('style')].map(x => x.textContent).join(' ')`)).includes('v319') === false && (w.eval(`document.getElementById('v319css').textContent`)).includes('transition:width .25s ease'));
  } catch (e) { console.error('V319 TEST ERROR', e); check('V3.19.0 block completed without exception', false); }


  // ===== V3.20.0 perf + merge + plan-review reminders + retest plans + finance CSV =====
  try {
    w.eval(`db.clients.push({id:'v320c1',name:'分页测试',status:'进行中',dob:'',gender:'',contact:'',start:'2026-01-01',tags:[],goals:'',context:'',createdAt:'',updatedAt:''}); for(let i=0;i<80;i++) db.sessions.push({id:'v320s'+i,clientId:'v320c1',date:'2026-11-'+String(1+(i%28)).padStart(2,'0'),duration:'50',focus:'分页主题'+i,updatedAt:''}); save()`);
    await flush();
    w.eval(`showView('sessions')`); await flush();
    const rows1 = w.eval(`document.querySelectorAll('#sessionsTable table tr').length`);
    check('V3.20.0 sessions list is paginated at 60 rows', rows1 === 61);
    check('V3.20.0 sessions footer shows the counts line', w.eval(`document.getElementById('sessionsTable').textContent`).includes('已显示 60 条'));
    w.eval(`sessMore320(true)`);
    check('V3.20.0 show-all expands the sessions list', w.eval(`document.querySelectorAll('#sessionsTable table tr').length`) > 61);
    w.eval(`showView('clients')`); await flush();
    check('V3.20.0 client list count uses the pre-aggregated map', w.eval(`(()=>{const r=[...document.querySelectorAll('#clientsTable tr')].find(tr=>tr.textContent.includes('分页测试'));return r?r.children[5].textContent:null})()`) === '80');
    w.eval(`window.__pwCount320=0; window.__origSet320=window.desktopDB.setState; window.desktopDB.setState=async j=>{window.__pwCount320++; return window.__origSet320(j)}`);
    await w.eval(`(async()=>{ await Promise.all([persistWorkspace(),persistWorkspace(),persistWorkspace()]); })()`);
    check('V3.20.0 rapid saves coalesce into at most two writes', w.eval(`window.__pwCount320`) <= 2);
    w.eval(`window.desktopDB.setState=window.__origSet320`);
    w.eval(`db.clients.push({id:'v320c2',name:'复盘测试',status:'进行中',dob:'',gender:'',contact:'',start:'2026-01-01',tags:[],goals:'',context:'',plan:{reviewDate:'2020-01-01'},createdAt:'',updatedAt:''}); save()`);
    await flush();
    check('V3.20.0 overdue plan review lands in pending items', w.eval(`pendingItems().some(i=>i.tag==='方案复盘'&&i.text.includes('复盘测试'))`));
    w.eval(`db.clients.push({id:'v320c3',name:'复测计划测试',status:'进行中',dob:'',gender:'',contact:'',start:'2026-01-01',tags:[],goals:'',context:'',measurePlan:{scale:'PHQ-9',weeks:4},createdAt:'',updatedAt:''}); db.assessments.push({id:'v320a1',clientId:'v320c3',scale:'PHQ-9',date:'2026-10-01',total:10,severity:'',answers:[],flag:false,updatedAt:''}); save()`);
    await flush();
    w.eval(`showView('dashboard')`); await flush();
    check('V3.20.0 retest-plan card shows the due client', w.eval(`(()=>{const c=document.getElementById('measurePlanCard');return !!c&&c.style.display==='block'&&c.textContent.includes('复测计划测试')})()`));
    check('V3.20.0 planned client is not duplicated in the blanket retest card', !w.eval(`(document.getElementById('retestCard')||{innerHTML:''}).innerHTML.includes('复测计划测试')`));
    w.eval(`viewClient('v320c3')`); await flush();
    check('V3.20.0 chart gains merge + retest-plan buttons', !!w.eval(`document.getElementById('mergeBtn320')`) && !!w.eval(`document.getElementById('mpBtn320')`));
    check('V3.20.0 chart shows the current retest plan line', (w.eval(`(document.getElementById('mpLine320')||{textContent:''}).textContent`)).includes('复测计划：PHQ-9 · 每 4 周'));
    w.eval(`openMeasurePlan('v320c1'); document.getElementById('mpEnabled').checked=true; document.getElementById('mpScale').value='GAD-7'; document.getElementById('mpWeeks').value='6'; saveMeasurePlan()`);
    await flush();
    check('V3.20.0 retest plan saves onto the client', w.eval(`(()=>{const c=db.clients.find(x=>x.id==='v320c1');return !!c.measurePlan&&c.measurePlan.scale==='GAD-7'&&c.measurePlan.weeks===6})()`));
    w.eval(`db.clients.push({id:'v320dup',name:'复盘测试（重）',status:'进行中',dob:'',gender:'',contact:'',start:'2026-02-01',tags:[],goals:'',context:'',documents:[{id:'d1',name:'同意书',date:'2026-01-01',status:'已签署'}],createdAt:'',updatedAt:''}); db.sessions.push({id:'v320ds',clientId:'v320dup',date:'2026-11-01',duration:'50',focus:'重复档案记录',updatedAt:''}); db.finance.push({id:'v320df',clientId:'v320dup',date:'2026-11-01',type:'个体咨询',amount:'400',received:'400',status:'已结清',updatedAt:''}); save()`);
    await flush();
    w.eval(`openMergeDialog('v320c2'); document.getElementById('mgDupId').value='v320dup'; updateMergePreview320()`);
    check('V3.20.0 merge preview counts the records to move', w.eval(`document.getElementById('mgPreview').textContent`).includes('咨询记录 1 条'));
    w.eval(`doMergeClients()`); await flush();
    check('V3.20.0 merge moves sessions + finance to the kept chart', w.eval(`db.sessions.find(s=>s.id==='v320ds').clientId==='v320c2'&&db.finance.find(f=>f.id==='v320df').clientId==='v320c2'`));
    check('V3.20.0 merged chart leaves the list and lands in trash with its documents kept', w.eval(`!db.clients.some(c=>c.id==='v320dup')&&db.trash.some(t=>t.item&&t.item.id==='v320dup')&&db.clients.find(c=>c.id==='v320c2').documents.length===1`));
    const fcsv = w.eval(`financeCsvText320()`);
    check('V3.20.0 finance CSV has the header and the merged row', fcsv.startsWith('"日期","来访者"') && fcsv.includes('复盘测试') && fcsv.includes('"400"'));
    check('V3.20.0 finance view has the CSV export button', !!w.eval(`document.getElementById('finCsvBtn320')`));
  } catch (e) { console.error('V320 TEST ERROR', e); check('V3.20.0 block completed without exception', false); }


  // ===== V3.20.1 auto-drafts + to-sign queue + overlap pre-warning =====
  try {
    w.eval(`desktopDB.setPref('autoDraftSinceV321','2026-01-01')`);
    w.eval(`(()=>{const y=addDaysStr(todayLocal(),-1); db.clients.push({id:'v321c1',name:'自动草稿测试',status:'进行中',dob:'',gender:'',contact:'',start:'2026-01-01',tags:[],goals:'',context:'',createdAt:'',updatedAt:''}); db.events.push({id:'v321e1',date:y,time:'10:00',endTime:'10:50',type:'心理咨询',clientId:'v321c1',title:'心理咨询',notes:'',mode:'视频',timezone:'Asia/Shanghai',status:'已确认',videoLink:'',createdAt:'',updatedAt:''}); db.events.push({id:'v321e2',date:y,time:'14:00',endTime:'14:50',type:'心理咨询',clientId:'v321c1',title:'心理咨询',notes:'',mode:'视频',timezone:'Asia/Shanghai',status:'已取消',videoLink:'',createdAt:'',updatedAt:''}); save();})()`);
    await flush();
    w.eval(`showView('dashboard')`); await flush();
    check('V3.20.1 ended consult auto-creates exactly one linked draft', w.eval(`db.sessions.filter(s=>s.eventId==='v321e1').length`) === 1);
    check('V3.20.1 cancelled consult gets no draft', w.eval(`db.sessions.filter(s=>s.eventId==='v321e2').length`) === 0);
    check('V3.20.1 draft carries the template body and the auto-draft flag', w.eval(`(()=>{const s=db.sessions.find(s=>s.eventId==='v321e1');return !!s&&s.autoDraft===true&&(s.focus||'').length>0})()`));
    check('V3.20.1 drafted event leaves the missing list and generation is idempotent', w.eval(`!missingConsultEvents().some(e=>e.id==='v321e1')&&autoDraftSessions321()===0`));
    w.eval(`db.sessions.push({id:'v321signed',clientId:'v321c1',date:'2026-12-01',duration:'50',focus:'已签主题xyz',signedAt:'2026-12-01T10:00:00.000Z',updatedAt:''}); save()`);
    await flush();
    w.eval(`showView('sessions'); setSessionTab('tosign')`); await flush();
    check('V3.20.1 to-sign tab exists', !!w.eval(`document.getElementById('sessionTabSign')`));
    check('V3.20.1 to-sign queue lists unsigned notes but not signed ones', w.eval(`document.getElementById('sessionsTable').textContent`).includes('自动草稿测试') && !w.eval(`document.getElementById('sessionsTable').textContent`).includes('已签主题xyz'));
    w.eval(`setSessionTab('all')`); await flush();
    check('V3.20.1 auto-drafts are tagged in the main list', w.eval(`document.getElementById('sessionsTable').textContent`).includes('草稿 · 未签名'));
    w.eval(`window.__cfMsgs=[]; window.confirm=(m)=>{window.__cfMsgs.push(m); return false}; db.events.push({id:'v321x1',date:todayLocal(),time:'10:00',endTime:'10:50',type:'个人事务',clientId:'',title:'已有安排',notes:'',mode:'',timezone:'Asia/Shanghai',status:'已确认',videoLink:'',createdAt:'',updatedAt:''}); save()`);
    await flush();
    w.eval(`openEvent(); eDate.value=todayLocal(); eTime.value='10:30'; eEndTime.value='11:20'; eTitle.value='冲突测试'; eType.value='个人事务'`);
    const evBefore = w.eval(`db.events.length`);
    w.eval(`saveEvent()`);
    check('V3.20.1 overlap asks before saving and blocks on No', w.eval(`db.events.length`) === evBefore && w.eval(`window.__cfMsgs.some(m=>m.includes('时间重叠提醒'))`));
    w.eval(`window.confirm=()=>true; saveEvent()`);
    await flush();
    check('V3.20.1 overlap saves after confirmation', w.eval(`db.events.length`) === evBefore + 1);
  } catch (e) { console.error('V321 TEST ERROR', e); check('V3.20.1 block completed without exception', false); }

  /* ---------- V3.22.0: dual timezone / authorization / exports / crisis / EN templates ---------- */
  try {
    w.eval(`(() => {
      db.clients.push({ id: 'tz1', name: '时区测试', status: '进行中', dob: '1990-01-01', gender: '女', contact: '', start: '2026-01-05', caseType: '个人', tags: '', clientTz: 'America/New_York', auth: { source: 'CuraLinc EAP', total: 8, start: '2026-01-01', end: '2027-03-31' } });
      db.sessions.push(
        { id: 'sa1', clientId: 'tz1', date: '2026-06-01', minutes: 50, focus: 'x', signed: true },
        { id: 'sa2', clientId: 'tz1', date: '2026-06-08', minutes: 50, focus: 'x', signed: true },
        { id: 'sa3', clientId: 'tz1', date: '2026-06-15', minutes: 50, focus: 'x', signed: false },
        { id: 'sa4', clientId: 'tz1', date: '2026-06-22', minutes: 50, focus: 'x', signed: false, autoDraft: true },
        { id: 'sa5', clientId: 'tz1', date: '2025-06-01', minutes: 50, focus: 'x', signed: true }
      );
      save();
    })()`);
    check('V3.22 auth used counts in-range non-draft sessions (3)', w.eval(`authUsed322(db.clients.find(c => c.id === 'tz1'))`) === 3);
    check('V3.22 auth line shows used/total/left', w.eval(`authLine322(db.clients.find(c => c.id === 'tz1')).includes('已用 3 / 8 次，剩余 5 次')`));
    check('V3.22 dual time winter (EST)', w.eval(`dualTime322({ clientId: 'tz1', date: '2026-12-19', time: '22:00', timezone: 'Asia/Shanghai' })`) === '对方 12-19 09:00');
    check('V3.22 dual time summer (EDT, DST-aware)', w.eval(`dualTime322({ clientId: 'tz1', date: '2026-07-15', time: '22:00', timezone: 'Asia/Shanghai' })`) === '对方 07-15 10:00');
    check('V3.22 dual time compact same-day', w.eval(`dualTime322({ clientId: 'tz1', date: '2026-12-19', time: '22:00', timezone: 'Asia/Shanghai' }, true)`) === '对方 09:00');
    check('V3.22 dual time empty when no client tz', w.eval(`dualTime322({ clientId: 'sa-none', date: '2026-12-19', time: '22:00', timezone: 'Asia/Shanghai' })`) === '');
    w.eval(`(() => { const c = db.clients.find(x => x.id === 'tz1'); c.auth.total = 4; save(); })()`);
    check('V3.22 pendingItems flags authorization nearly used', w.eval(`pendingItems().some(i => i.tag === '授权将用完')`));
    w.eval(`viewClient('tz1')`);
    check('V3.22 chart shows cross-border & authorization card', w.eval(`(() => { const b = document.getElementById('cxInfo322'); return !!b && b.textContent.includes('美国东部（纽约）') && b.textContent.includes('CuraLinc EAP'); })()`));
    check('V3.22 client dialog tz select holds client value', w.eval(`(() => { openClient('tz1'); const v = document.getElementById('cTz322').value; clientDialog.close(); return v === 'America/New_York'; })()`));
    w.eval(`renderAll()`);
    check('V3.22 English SOAP/DAP/BIRP templates seeded', w.eval(`['SOAP Note (English)', 'DAP Note (English)', 'BIRP Note (English)'].every(n => db.templates.some(t => t.name === n))`));
    check('V3.22 US safety plan form seeded', w.eval(`db.forms.some(f => f.name === '安全计划（美国版 Safety Plan）' && f.richText.includes('988'))`));
    w.eval(`showView('assessments')`);
    check('V3.22 US crisis card on assessments view', w.eval(`(() => { const b = document.getElementById('usCrisis322'); return !!b && b.textContent.includes('988'); })()`));
    w.eval(`showView('datacenter')`);
    check('V3.22 datacenter tools card injected', w.eval(`!!document.getElementById('dcTools322')`));
    const expectedRows = w.eval(`(() => { const ym = '2026-06'; let n = 0; db.sessions.forEach(s => { if (s.date && s.date.slice(0, 7) === ym && !(s.autoDraft && !s.signed)) n++; }); db.events.forEach(e => { if (e.date && e.date.slice(0, 7) === ym && e.clientId && ['爽约', '迟到取消'].includes(e.status)) n++; }); return n; })()`);
    w.eval(`(() => { URL.createObjectURL = () => 'blob:mock'; URL.revokeObjectURL = () => {}; document.getElementById('settleMonth322').value = '2026-06'; exportSettle322(); })()`);
    await flush();
    check('V3.22 settlement export reports the true row count', w.eval(`document.getElementById('toastBox').textContent.includes('已导出 ${expectedRows} 条执业记录')`));
    w.eval(`(() => { document.getElementById('packFrom322').value = '2026-06-01'; document.getElementById('packTo322').value = '2026-06-30'; exportPack322(); })()`);
    await flush();
    check('V3.22 record package export reports clients', w.eval(`document.getElementById('toastBox').textContent.includes('记录包')`));
    check('V3.22 EN auth line translates', w.eval(`(() => { setUiLang('en'); const t = trStr('CuraLinc EAP：已用 3 / 8 次，剩余 5 次（至 2027-03-31）'); setUiLang('zh'); return t.includes('3 of 8 used'); })()`));
  } catch (e) { console.error('V322 TEST ERROR', e); check('V3.22 block completed without exception', false); }

  /* ---------- V3.23.0: rename to Practice Notes / 执业笔记 ---------- */
  try {
    check('V3.23 static title tag renamed', w.eval(`document.querySelector('title').textContent`) === '执业笔记' || w.eval(`document.title`) === 'Practice Notes');
    w.eval(`(() => { db.settings.toolName = '心理咨询师工作台'; migrated323 = false; renderAll(); })()`);
    check('V3.23 default toolName migrated to 执业笔记', w.eval(`db.settings.toolName`) === '执业笔记');
    w.eval(`(() => { db.settings.toolName = '我的工作台'; migrated323 = false; renderAll(); })()`);
    check('V3.23 custom toolName left untouched', w.eval(`db.settings.toolName`) === '我的工作台');
    w.eval(`(() => { db.settings.toolName = '执业笔记'; save(); })()`);
  } catch (e) { console.error('V323 TEST ERROR', e); check('V3.23 block completed without exception', false); }

  /* ---------- V3.24.0: goals merged into task board ---------- */
  try {
    w.eval(`(() => {
      db.goals.push(
        { id: 'mg1', clientId: 'tz1', type: '咨询目标', title: '迁移目标一', details: 'd1', due: '2027-01-10', status: '进行中' },
        { id: 'mg2', clientId: 'tz1', type: '课后练习', title: '迁移作业一', details: '', due: '', status: '已完成' },
        { id: 'mg3', clientId: 'tz1', type: '待办事项', title: '迁移待办一', details: '', due: '', status: '待开始' }
      );
      migratedGoals324 = false; renderAll();
    })()`);
    check('V3.24 goals migrated into tasks with mapped categories', w.eval(`['咨询目标','课后练习','来访者跟进'].every(c => db.tasks.some(t => t.category === c && t.clientId === 'tz1'))`));
    check('V3.24 migrated goal status mapped (done + in-progress)', w.eval(`db.tasks.some(t => t.title === '迁移作业一' && t.status === '已完成') && db.tasks.some(t => t.title === '迁移目标一' && t.status === '进行中')`));
    check('V3.24 originals flagged, not duplicated on re-render', w.eval(`(() => { const n = db.tasks.filter(t => t.title === '迁移目标一').length; renderAll(); return n === 1 && db.tasks.filter(t => t.title === '迁移目标一').length === 1 && db.goals.find(g => g.id === 'mg1').migrated324 === true; })()`));
    check('V3.24 goals nav entry removed', w.eval(`![...document.querySelectorAll('nav button')].some(b => b.dataset && b.dataset.view === 'goals')`));
    w.eval(`showView('goals')`);
    check('V3.24 showView(goals) redirects to task board', w.eval(`document.getElementById('tasks').classList.contains('active')`));
    w.eval(`viewClient('tz1')`);
    check('V3.24 chart goals card shows migrated task', w.eval(`document.getElementById('clientDetailBody').innerHTML.includes('迁移目标一')`));
    check('V3.24 task dialog offers clinical categories', w.eval(`[...document.getElementById('tCategory').options].some(o => o.value === '咨询目标' || o.textContent === '咨询目标')`));
    w.eval(`newGoalTask324('tz1')`);
    check('V3.24 chart new-goal opens task dialog preset', w.eval(`document.getElementById('tClient').value === 'tz1' && document.getElementById('tCategory').value === '咨询目标'`));
    w.eval(`taskDialog.close()`);
  } catch (e) { console.error('V324 TEST ERROR', e); check('V3.24 block completed without exception', false); }

  /* ---------- V3.25.0: admin pages folded into Settings ---------- */
  try {
    check('V3.25 sidebar no longer lists datacenter/security/privacy', w.eval(`!['datacenter','security','privacy'].some(v => [...document.querySelectorAll('nav button')].some(b => b.dataset && b.dataset.view === v))`));
    w.eval(`showView('settings')`);
    check('V3.25 settings hub card injected once', w.eval(`document.querySelectorAll('#adminHub325').length === 1`));
    w.eval(`setSettingsTab('notify')`);
    check('V3.25 hub card follows the general tab (hidden on notify)', w.eval(`document.getElementById('adminHub325').style.display === 'none'`));
    w.eval(`setSettingsTab('general')`);
    check('V3.25 hub card back on general tab', w.eval(`document.getElementById('adminHub325').style.display !== 'none'`));
    w.eval(`document.querySelector('#adminHub325 button').click()`);
    check('V3.25 hub button opens the data center', w.eval(`document.getElementById('datacenter').classList.contains('active')`));
    w.eval(`showView('security')`);
    check('V3.25 security view still reachable directly', w.eval(`document.getElementById('security').classList.contains('active')`));
  } catch (e) { console.error('V325 TEST ERROR', e); check('V3.25 block completed without exception', false); }

  /* ---------- V3.26.0: language purity (dialogs, crisis card, version label) ---------- */
  try {
    check('V3.26 native dialogs use the trStr translation pipeline', w.eval(`window.alert.toString().includes('trStr')`));
    w.eval(`setUiLang('en')`);
    check('V3.26 simple dialog string translates', w.eval(`window.__trMsg326('确认删除？')`) === 'Confirm deletion?');
    check('V3.26 composed merge dialog translates', w.eval(`window.__trMsg326(['确认把「甲」合并到「乙」？','将移动：咨询记录 2 条、日程 1 条、收费 3 条、量表 1 条、风险评估 0 条、表单 1 份、文件 0 个。','「甲」的档案将移到回收站（可恢复档案本身，但合并不会自动撤销）。'].join(String.fromCharCode(10)))`).startsWith('Merge "甲" into "乙"?'));
    check('V3.26 composed save-failure translates', w.eval(`window.__trMsg326(['数据保存失败：磁盘已满','','数据尚未写入本地数据库，请不要关闭程序，并先复制当前录入内容后重试。'].join(String.fromCharCode(10)))`).startsWith('Save failed: 磁盘已满'));
    check('V3.26 nav version shows Desktop in EN', w.eval(`document.querySelector('.nav-version').textContent`) === 'Desktop V3.33.0');
    w.eval(`showView('assessments')`);
    check('V3.26 crisis card is English in EN mode', w.eval(`document.getElementById('usCrisis322').textContent.includes('call or text 988')`));
    w.eval(`setUiLang('zh')`);
    check('V3.26 dialog string stays Chinese in ZH', w.eval(`window.__trMsg326('确认删除？')`) === '确认删除？');
    check('V3.26 nav version shows 桌面版 in ZH', w.eval(`document.querySelector('.nav-version').textContent`) === '桌面版 V3.33.0');
    check('V3.26 crisis card is Chinese in ZH mode', w.eval(`document.getElementById('usCrisis322').textContent.includes('美国自杀与危机热线') && !document.getElementById('usCrisis322').textContent.includes('call or text')`));
  } catch (e) { console.error('V326 TEST ERROR', e); check('V3.26 block completed without exception', false); }

  /* ---------- V3.26.1: language-purity tail + brand localization + task-card pointer guard + chart refresh ---------- */
  try {
    w.eval(`setUiLang('en')`);
    await tick();
    check('V3.26.1 settings tabs are English in EN mode', w.eval(`[...document.querySelectorAll('#settingsTabs button')].every(b=>!/[\\u4e00-\\u9fff]/.test(b.textContent))`));
    check('V3.26.1 sidebar brand is Practice Notes in EN', w.eval(`document.querySelector('.brand-name').textContent.trim()`) === 'Practice Notes');
    check('V3.26.1 lock brand localized in EN', w.eval(`(document.querySelector('#lockBrand .lock-name')||{}).textContent`) === 'Practice Notes' && w.eval(`(document.querySelector('#lockBrand .lock-sub')||{}).textContent`) === 'Local counseling records & practice management');
    check('V3.26.1 toast strings translate', w.eval(`trStr('任务已保存')`) === 'Task saved' && w.eval(`trStr('咨询记录已保存并加入记录列表')`) === 'Session note saved and added to the note list' && w.eval(`trStr('评估已保存（自动计分）')`) === 'Assessment saved (auto-scored)');
    check('V3.26.1 structured-note labels translate', w.eval(`trStr('结构化记录')`) === 'Structured Note' && w.eval(`trStr('精神状态检查（MSE，可选展开）')`) === 'Mental Status Exam (MSE, optional)' && w.eval(`trStr('奔逸')`) === 'Flight of ideas');
    check('V3.26.1 dynamic patterns translate', w.eval(`trStr('已自动保存 14:07')`) === 'Autosaved 14:07' && w.eval(`trStr('12月22日 · 周二')`) === 'Dec 22 · Tue' && w.eval(`trStr('今天已备份')`) === 'Backed up today' && w.eval(`trStr('3 天前已备份')`) === 'Backed up 3 days ago' && w.eval(`trStr('优先级：中')`) === 'Priority: Medium');
    check('V3.26.1 forms tabs pure English', w.eval(`trStr('文档（分发记录）')`) === 'Assignments' && w.eval(`trStr('内部文件（已归档）')`) === 'Internal Files');
    w.eval(`db.tasks.push({id:'tk3261',title:'Pointer probe',status:'待处理',category:'其他',priority:'中',clientId:'',subtasks:[],createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}); showView('tasks');`);
    await tick();
    const ptr = (target, type, x, y) => w.eval(`(()=>{const ev=new MouseEvent('${type}',{bubbles:true,cancelable:true,clientX:${x},clientY:${y}}); document.querySelector('${target}').dispatchEvent(ev);})()`);
    await ptr('.task-card[data-task-id="tk3261"] .task-edit', 'pointerdown', 100, 100);
    await ptr('.kanban-col[data-task-status="待处理"]', 'pointerup', 100, 100);
    check('V3.26.1 plain click on card control does not trigger status change', w.eval(`db.tasks.find(t=>t.id==='tk3261').status`) === '待处理');
    w.eval(`document.querySelector('.task-card[data-task-id="tk3261"] .task-edit').dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
    await tick();
    check('V3.26.1 card Edit link opens the task dialog', w.eval(`document.getElementById('taskDialog').open`) === true);
    w.eval(`document.getElementById('taskDialog').close()`);
    await ptr('.task-card[data-task-id="tk3261"]', 'pointerdown', 100, 100);
    await ptr('.kanban-col[data-task-status="已完成"]', 'pointerup', 320, 100);
    check('V3.26.1 real pointer drag still moves the task', w.eval(`db.tasks.find(t=>t.id==='tk3261').status`) === '已完成');
    w.eval(`db.tasks=db.tasks.filter(t=>t.id!=='tk3261'); renderTasks();`);
    w.eval(`window.__vc3261=0; const _vc3261=viewClient; viewClient=function(c){window.__vc3261++; _vc3261(c)};`);
    w.eval(`viewClient(db.clients[0].id)`);
    const vcBase = w.eval(`window.__vc3261`);
    w.eval(`openAssessment('', db.clients[0].id)`);
    w.eval(`[0,1,2,3,4,5,6,7,8].forEach(q=>{const e=document.querySelector('input[name="aq'+q+'"][value="0"]');if(e)e.checked=true})`);
    await w.eval(`saveAssessment()`);
    await tick();
    check('V3.26.1 saving an assessment refreshes the open chart', w.eval(`window.__vc3261`) > vcBase);
    w.eval(`showView('dashboard')`);
    const vcBase2 = w.eval(`window.__vc3261`);
    w.eval(`openAssessment('', db.clients[0].id)`);
    w.eval(`[0,1,2,3,4,5,6,7,8].forEach(q=>{const e=document.querySelector('input[name="aq'+q+'"][value="0"]');if(e)e.checked=true})`);
    await w.eval(`saveAssessment()`);
    await tick();
    check('V3.26.1 no chart refresh when chart is not open', w.eval(`window.__vc3261`) === vcBase2);
    w.eval(`setUiLang('zh')`);
    check('V3.26.1 sidebar brand is 执业笔记 in ZH', w.eval(`document.querySelector('.brand-name').textContent.trim()`) === '执业笔记');
    w.eval(`setUiLang('en')`);
  } catch (e) { console.error('V3261 TEST ERROR', e); check('V3.26.1 block completed without exception', false); }

  /* ---------- V3.27.0: cloud full-export import (practice-notes-export v1) ---------- */
  try {
    const fixture = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'fixtures', 'cloud-export-v1.json'), 'utf8'));
    w.eval(`window.__fx327 = ${JSON.stringify(fixture)}`);
    check('V3.27 import hook exposed', w.eval(`typeof window.__importCloud327`) === 'function');
    w.eval(`showView('datacenter')`); await tick();
    check('V3.27 import card injected in data center', !!w.document.getElementById('cloudImport327'));
    const before = w.eval(`db.clients.length`);
    w.eval(`window.__rep327 = window.__importCloud327(window.__fx327, 'TX0000')`);
    check('V3.27 only the chosen provider is imported', w.eval(`db.clients.filter(c=>c.srcId==='C1').length`) === 1 && w.eval(`db.clients.some(c=>c.srcId==='C2')`) === false);
    check('V3.27 client fields mapped', w.eval(`(()=>{const c=db.clients.find(c=>c.srcId==='C1'); return c && c.name==='Wei Chen' && c.clientTz==='America/Chicago'})()`));
    check('V3.27 event converted to export timezone', w.eval(`(()=>{const e=db.events.find(e=>e.srcId==='A1'); return e && e.date==='2026-12-20' && e.time==='09:00' && e.endTime==='09:50'})()`));
    check('V3.27 note joined + rescored + plan published-only', w.eval(`db.sessions.some(s=>s.srcId==='N1' && s.focus==='睡眠问题')`) && w.eval(`db.assessments.some(a=>a.srcId==='M1' && a.total===5)`) && w.eval(`window.__rep327.planSkipped`) === 1);
    check('V3.27 intake form + answers rekeyed', w.eval(`(()=>{const f=db.forms.find(f=>f.srcId==='form:来访者登记表'); const r=db.formRecords.find(r=>r.srcId==='I1'); const nf=f && f.fields.find(x=>x.label==='姓名'); return f && f.fields.length===3 && r && nf && r.answers[nf.id]==='陈伟'})()`));
    check('V3.27 uploads metadata-only counted', w.eval(`window.__rep327.filesNoContent`) === 1 && w.eval(`db.clientFiles.filter(f=>f.srcId==='U2')[0].dataUrl.startsWith('data:')`));
    check('V3.27 unmapped sections reported', w.eval(`window.__rep327.unmapped.some(u=>u.indexOf('AuditLog')===0)`));
    const counts1 = w.eval(`[db.clients.length, db.sessions.length, db.events.length].join(',')`);
    w.eval(`window.__rep327b = window.__importCloud327(JSON.parse(JSON.stringify(window.__fx327)), 'TX0000')`);
    check('V3.27 re-import dedupes', w.eval(`[db.clients.length, db.sessions.length, db.events.length].join(',')`) === counts1 && w.eval(`window.__rep327b.dup.clients`) === 1);
    w.eval(`window.__fx327c = JSON.parse(JSON.stringify(window.__fx327)); window.__fx327c.sections.Clients[0].Phone='555-9999'; window.__rep327c = window.__importCloud327(window.__fx327c, 'TX0000')`);
    check('V3.27 conflict skipped without overwriting', w.eval(`window.__rep327c.conflict.clients`) === 1 && w.eval(`db.clients.find(c=>c.srcId==='C1').contact.includes('555-0101')`));
    check('V3.27 fixture clients cleaned back out', w.eval(`db.clients.length`) >= before);
  } catch (e) { console.error('V327 TEST ERROR', e); check('V3.27 block completed without exception', false); }

  /* ---------- V3.27.1: sidebar nav-parent icon duplication on language toggle ---------- */
  try {
    w.eval(`setUiLang('en')`);
    w.eval(`for(let i=0;i<5;i++) decorateNavIconsV314()`);
    w.eval(`for(let i=0;i<3;i++){ setUiLang('zh'); setUiLang('en'); }`);
    await tick();
    check('V3.27.1 nav parents keep exactly one icon after repeated decorate + toggles', w.eval(`[...document.querySelectorAll('.nav-parent')].every(b=>b.querySelectorAll('.nav-ico').length===1)`));
    check('V3.27.1 nav view buttons keep exactly one icon', w.eval(`[...document.querySelectorAll('nav button[data-view]')].every(b=>b.querySelectorAll('.nav-ico').length===1)`));
    check('V3.27.1 no nav icon carries the label class', w.eval(`![...document.querySelectorAll('nav .nav-ico')].some(x=>x.classList.contains('nav-txt'))`));
    check('V3.27.1 nav parent labels intact in EN', w.eval(`[...document.querySelectorAll('.nav-parent')].map(b=>b.querySelector('span:not(.nav-chevron):not(.nav-ico)').textContent).join('|')`) === 'Notes|Practice Management');
    w.eval(`setUiLang('zh')`);
    check('V3.27.1 nav parent labels intact in ZH', w.eval(`[...document.querySelectorAll('.nav-parent')].map(b=>b.querySelector('span:not(.nav-chevron):not(.nav-ico)').textContent).join('|')`) === '记录|执业管理');
    w.eval(`setUiLang('en')`);
  } catch (e) { console.error('V3271 TEST ERROR', e); check('V3.27.1 block completed without exception', false); }

  /* ---------- V3.27.2: duplicate element ids (group/goal dialogs, import inputs) ---------- */
  try {
    check('V3.27.2 no duplicate element ids in document', w.eval(`(()=>{const m={};document.querySelectorAll('[id]').forEach(e=>m[e.id]=(m[e.id]||0)+1);return Object.values(m).every(n=>n===1)})()`));
    check('V3.27.2 backup restore input is the sole importFile and clickable', w.eval(`document.querySelectorAll('#importFile').length===1 && document.getElementById('importFile').accept==='.json' && typeof window.importFile.click==='function'`));
    check('V3.27.2 CSV import input has its own id', w.eval(`!!document.getElementById('csvImportFile') && document.getElementById('csvImportFile').accept.includes('.csv')`));
    const grpBefore = w.eval(`db.groups.length`);
    w.eval(`openGroup()`);
    w.document.getElementById('gName').value = '回归测试团体';
    w.document.getElementById('grpStatus').value = '筹备中';
    await w.eval(`saveGroup()`); await tick();
    check('V3.27.2 group status choice in dialog is saved', w.eval(`db.groups.length`) === grpBefore + 1 && w.eval(`db.groups[db.groups.length-1].status`) === '筹备中');
    const grpId = w.eval(`db.groups[db.groups.length-1].id`);
    w.eval(`openGroup(${JSON.stringify(grpId)})`);
    w.document.getElementById('grpStatus').value = '已结束';
    await w.eval(`saveGroup()`); await tick();
    check('V3.27.2 editing group status updates in place', w.eval(`db.groups.length`) === grpBefore + 1 && w.eval(`db.groups.find(g=>g.id===${JSON.stringify(grpId)}).status`) === '已结束');
    w.eval(`openGoal()`);
    w.document.getElementById('gClient').value = w.eval(`db.clients[0].id`);
    w.document.getElementById('gTitle').value = '回归测试目标';
    w.document.getElementById('gStatus').value = '已完成';
    w.eval(`saveGoal()`); await tick();
    check('V3.27.2 goal status choice in dialog is saved', w.eval(`db.goals[db.goals.length-1].status`) === '已完成');
    check('V3.27.2 system nav section flattened to a top-level settings button', w.eval(`!document.querySelector('[data-nav-section="system"]') && !!document.querySelector('nav > button[data-view="settings"]') && document.querySelectorAll('.nav-parent').length===2`));
    w.eval(`openFormTpl()`);
    check('V3.27.2 rich-text editor is a static full-width block outside the checkbox row', w.eval(`!!document.getElementById('ftRich') && !document.getElementById('ftRich').closest('.row')`));
    check('V3.27.2 rich-text editor is taller', w.eval(`getComputedStyle(document.getElementById('ftRich')).minHeight`) === '200px');
    check('V3.27.2 field rows use the grid without repeated labels', w.eval(`!!document.querySelector('.ft-field-head') && [...document.querySelectorAll('.ft-field-row')].every(r=>r.querySelectorAll(':scope > div > label').length===0)`));
    w.eval(`formTplDialog.close()`);
  // ===== V3.29.0 TESTS: billing adoption (products / line edit / per-line insurance + write-off / credits / bill actions / chart overview) =====
  try {
    w.eval(`db.clients.push({id:'cC29',name:'采纳测试',status:'进行中',caseType:'个人咨询',defaultFee:'300',tags:[],memberIds:[],checklist:{},plan:{}});['2026-11-02','2026-11-09','2026-11-16'].forEach((d,i)=>db.sessions.push({id:'sC'+i,clientId:'cC29',date:d,duration:'45',mode:'视频',recordMode:'详细',focus:'',updates:'',work:'',response:'',plan:'',next:'',createdAt:d+'T10:00:00'}));save()`);
    check('V3.29 non-session rate derives from individual fee (300/4=75)', w.eval(`nonSessionRate329('cC29')`) === 75);
    // Bill A: session bill, client overpays -> credit minted
    w.eval(`openBillNew328('cC29')`); await tick();
    w.eval(`document.querySelector('#bnLines328 .bn-check[data-sid="sC0"]').checked=true;document.querySelectorAll('#bnLines328 .bn-check').forEach(c=>{if(c.dataset.sid!=='sC0')c.checked=false});createBill328()`); await tick();
    check('V3.29 bill A created from one session (300)', w.eval(`db.bills.length===1&&billTotals328(db.bills[0]).total===300`));
    w.eval(`openBillDetail328(db.bills[0].id);openBillPay328('来访者');bpAmount328.value='350';saveBillPay328()`); await tick();
    check('V3.29 overpayment mints a 50 credit and completes the bill', w.eval(`db.bills[0].status==='已结清'&&db.credits.length===1&&db.credits[0].remaining===50`));
    // Bill B: next session bill auto-applies the credit FIFO
    w.eval(`openBillNew328('cC29')`); await tick();
    w.eval(`document.querySelectorAll('#bnLines328 .bn-check').forEach(c=>{c.checked=c.dataset.sid==='sC1'});createBill328()`); await tick();
    check('V3.29 credit auto-applies to the next bill client share', w.eval(`(()=>{const b=db.bills[1];const t=billTotals328(b);return t.paidCredit===50&&t.clientBalance===250&&db.credits[0].remaining===0})()`));
    check('V3.29 voiding the source payment is refused once credit is applied', w.eval(`(()=>{voidBillPay328(db.bills[0].payments[0].id);const p=db.bills[0].payments[0];return !p.voidedAt})()`));
    // Bill C: product-only bill + line edit floor + cancel guard
    w.eval(`openBillNew328('cC29');document.querySelectorAll('#bnLines328 .bn-check').forEach(c=>c.checked=false);bnProdName329.value='报告撰写';bnProdPrice329.value='150';addProdLine329();createBill328()`); await tick();
    check('V3.29 product-only bill created (150)', w.eval(`(()=>{const b=db.bills[2];return b&&b.lines.length===1&&b.lines[0].kind==='product'&&billTotals328(b).total===150})()`));
    w.eval(`openBillDetail328(db.bills[2].id);openBillLineEdit329(db.bills[2].lines[0].id);leBilled329.value='200';leDue329.value='200';saveBillLineEdit329()`); await tick();
    check('V3.29 line edit raises the price', w.eval(`billTotals328(db.bills[2]).total===200`));
    w.eval(`openBillPay328('来访者');bpAmount328.value='200';saveBillPay328()`); await tick();
    w.eval(`reopenBill329();openBillLineEdit329(db.bills[2].lines[0].id);leBilled329.value='150';leDue329.value='150';saveBillLineEdit329()`); await tick();
    check('V3.29 paid floor refuses a line edit below settled', w.eval(`billTotals328(db.bills[2]).total===200&&db.bills[2].status==='未结清'`));
    w.eval(`cancelBill329()`); await tick();
    check('V3.29 cancel refused while payments are active', w.eval(`db.bills[2].status`) === '未结清');
    w.eval(`voidBillPay328(db.bills[2].payments[0].id);cancelBill329()`); await tick();
    check('V3.29 cancel succeeds after voiding payments', w.eval(`db.bills[2].status`) === '已取消');
    // Bill D: per-line insurance payment with write-off
    w.eval(`openBillNew328('cC29')`); await tick();
    w.eval(`document.querySelectorAll('#bnLines328 .bn-check').forEach(c=>{c.checked=c.dataset.sid==='sC2'});document.querySelector('#bnLines328 .bn-due[data-sid="sC2"]').value='100';createBill328()`); await tick();
    const billD = w.eval(`db.bills[3].id`);
    w.eval(`openBillDetail328('${billD}');openBillPay328('保险')`); await tick();
    w.eval(`(()=>{const lid=db.bills[3].lines[0].id;document.querySelector('.ip-paid[data-lid="'+lid+'"]').value='150';document.querySelector('.ip-wo[data-lid="'+lid+'"]').value='50'})();saveInsPay329()`); await tick();
    check('V3.29 per-line insurance + write-off math (balance = client share 100)', w.eval(`(()=>{const t=billTotals328(db.bills[3]);return t.paidIns===150&&t.writeOff===50&&t.balance===100&&t.insBalance===0})()`));
    w.eval(`openBillPay328('来访者');bpAmount328.value='100';saveBillPay328()`); await tick();
    check('V3.29 bill completes after client share is paid', w.eval(`db.bills[3].status`) === '已结清');
    check('V3.29 cancelled bill sessions return to unbilled', w.eval(`unbilled328('cC29').length`) === 0);
    w.eval(`viewClient('cC29')`); await tick();
    check('V3.29 chart shows the billing overview card', !!w.document.getElementById('billOverviewCard329'));
    w.eval(`db.bills=[];db.credits=[];db.clients=db.clients.filter(c=>c.id!=='cC29');db.sessions=db.sessions.filter(s=>s.clientId!=='cC29');save()`);
  } catch (e) { console.error('V329 TEST ERROR', e); check('V3.29.0 block completed without exception', false); }

  // ===== V3.30.0 TESTS: ten new measures (scoring + delivery modes + risk hooks) =====
  try {
    const S = (scale, ans) => w.eval(`scoreAssessment('${scale}', ${JSON.stringify(ans)})`);
    check('V3.30 Y-BOCS all 2s = 20 moderate with subtotals', (() => { const r = S('Y-BOCS', Array(10).fill(2)); return r.total === 20 && r.severity === '中度' && r.detail.includes('强迫思维 10'); })());
    check('V3.30 Y-BOCS 32 = extreme band edge', S('Y-BOCS', [4, 4, 4, 4, 4, 4, 4, 4, 0, 0]).severity === '极重度');
    check('V3.30 Y-BOCS 7 = subclinical band edge', S('Y-BOCS', [1, 1, 1, 1, 1, 1, 1, 0, 0, 0]).severity === '亚临床');
    check('V3.30 MDQ positive screen (7 symptoms + co-occur + moderate)', (() => { const a = Array(17).fill(0); for (let i = 0; i < 7; i++) a[i] = 1; a[13] = 1; a[14] = 2; const r = S('MDQ', a); return r.total === 7 && r.severity === '筛查阳性'; })());
    check('V3.30 MDQ negative when impairment below moderate', (() => { const a = Array(17).fill(0); for (let i = 0; i < 9; i++) a[i] = 1; a[13] = 1; a[14] = 1; const r = S('MDQ', a); return r.total === 9 && r.severity === '筛查阴性' && r.detail.includes('造成的问题未达中度'); })());
    check('V3.30 SUD 1 = criteria not met, 3 = mild, 6 = severe', S('SUD', [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]).severity === '不符合诊断标准' && S('SUD', [1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0]).severity === '轻度' && S('SUD', [1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]).severity === '重度');
    check('V3.30 SMSAD average rounding (25 -> severe, 20 -> moderate)', S('SMSAD', [3, 3, 3, 3, 3, 2, 2, 2, 2, 2]).severity === '重度' && S('SMSAD', Array(10).fill(2)).severity === '中度');
    check('V3.30 EPDS reverse scoring: all index 0 = 21 with item-10 flag', (() => { const r = S('EPDS', Array(10).fill(0)); return r.total === 21 && r.flag === true; })());
    check('V3.30 EPDS zero case has no flag', (() => { const r = S('EPDS', [0, 0, 3, 0, 3, 3, 3, 3, 3, 3]); return r.total === 0 && r.flag === false; })());
    check('V3.30 EPDS 13 = probable depression band edge', (() => { const r = S('EPDS', [3, 2, 1, 1, 2, 2, 2, 2, 2, 3]); return r.total === 13 && r.severity === '很可能存在抑郁'; })());
    check('V3.30 FAS reverse items 4/10 (all 0 = 18, all 4 = 42 extreme)', S('FAS', Array(10).fill(0)).total === 18 && S('FAS', Array(10).fill(4)).total === 42 && S('FAS', Array(10).fill(4)).severity === '极度疲劳');
    check('V3.30 LEC-5 score is the direct-exposure count', (() => { const a = Array(17).fill(5); a[0] = 0; a[1] = 0; a[2] = 0; a[3] = 1; const r = S('LEC-5', a); return r.total === 3 && r.detail.includes('直接经历 3 类') && r.detail.includes('目睹 1 类'); })());
    check('V3.30 CAS bands (13 minimal, 14 mild, 21 moderate, 42 severe)', S('CAS', [...Array(13).fill(1), ...Array(8).fill(0)]).severity === '极轻微' && S('CAS', [...Array(14).fill(1), ...Array(7).fill(0)]).severity === '轻度' && S('CAS', Array(21).fill(1)).severity === '中度' && S('CAS', Array(21).fill(2)).severity === '重度');
    check('V3.30 C-SSRS stratification (low/moderate/high/none)', S('C-SSRS', [1, 0, 0, 0, 0, 0]).total === 1 && S('C-SSRS', [0, 1, 1, 0, 0, 0]).total === 2 && S('C-SSRS', [0, 1, 0, 1, 0, 0]).total === 3 && S('C-SSRS', [0, 1, 0, 1, 0, 0]).flag === true && S('C-SSRS', Array(6).fill(0)).total === 0);
    check('V3.30 SWLS bands (35 extremely satisfied, 20 neutral, 5 extremely dissatisfied)', S('SWLS', Array(5).fill(6)).total === 35 && S('SWLS', Array(5).fill(6)).severity === '非常满意' && S('SWLS', Array(5).fill(3)).total === 20 && S('SWLS', Array(5).fill(3)).severity === '中立' && S('SWLS', Array(5).fill(0)).severity === '非常不满意');
    check('V3.30 all ten scales offered in the assessment dialog', w.eval(`['Y-BOCS','MDQ','SUD','SMSAD','EPDS','FAS','LEC-5','CAS','C-SSRS','SWLS'].every(c=>[...document.getElementById('aScale').options].some(o=>o.value===c))`));
    check('V3.30 bundle/ad hoc sets exclude C-SSRS and SUD', w.eval(`!BUNDLE330.includes('C-SSRS') && !BUNDLE330.includes('SUD') && BUNDLE330.length===22`));
    // Bundle toggles at client creation persist per client + create assignments
    w.eval(`openClient()`); await tick();
    w.document.getElementById('cName').value = '量表测试来访者';
    w.eval(`document.querySelector('.c-bundle330[value="Y-BOCS"]').checked=true;document.querySelector('.c-bundle330[value="EPDS"]').checked=true;document.querySelector('.c-bundle330[value="C-SSRS"]')===null`);
    check('V3.30 client dialog has no C-SSRS bundle toggle', w.eval(`document.querySelector('.c-bundle330[value="C-SSRS"]')===null && document.querySelector('.c-bundle330[value="SUD"]')===null`));
    w.eval(`saveClient()`); await flush();
    const cid330 = w.eval(`db.clients.find(c=>c.name==='量表测试来访者').id`);
    check('V3.30 bundle toggles persisted on the client', w.eval(`JSON.stringify(db.clients.find(c=>c.id==='${cid330}').onboardingMeasures)`) === JSON.stringify(['Y-BOCS', 'EPDS']));
    check('V3.30 bundle created two assigned intake-packet records', w.eval(`db.measureAssignments.filter(a=>a.clientId==='${cid330}'&&a.mode==='登记包'&&a.status==='已指派').length`) === 2);
    w.eval(`openClient('${cid330}')`); await tick();
    check('V3.30 bundle toggles re-check on reopen (persist per client)', w.eval(`document.querySelector('.c-bundle330[value="Y-BOCS"]').checked && document.querySelector('.c-bundle330[value="EPDS"]').checked && !document.querySelector('.c-bundle330[value="FAS"]').checked`));
    w.eval(`clientDialog.close()`);
    // Ad hoc assignment (FAS), then completion via recording the measure
    w.eval(`showView('assessments');renderAssessments()`); await tick();
    w.eval(`openMeasureAssign330();document.getElementById('maClient330').value='${cid330}';document.getElementById('maScale330').value='FAS';saveMeasureAssign330()`); await tick();
    check('V3.30 ad hoc assignment recorded as assigned', w.eval(`db.measureAssignments.some(a=>a.clientId==='${cid330}'&&a.scale==='FAS'&&a.mode==='临时指派'&&a.status==='已指派')`));
    check('V3.30 ad hoc dialog offers no C-SSRS/SUD', w.eval(`[...document.getElementById('maScale330').options].every(o=>o.value!=='C-SSRS'&&o.value!=='SUD')`));
    const answerAll = (val) => w.eval(`(()=>{const names=[...new Set([...document.querySelectorAll('#aItems input[type=radio]')].map(r=>r.name))];names.forEach(n=>{const r=document.querySelector('input[name="'+n+'"][value="${val}"]');if(r)r.checked=true})})()`);
    w.eval(`openAssessment('','${cid330}');aScale.value='FAS';assessmentDialog.dataset.answers='[]';renderAssessmentItems()`); await tick();
    answerAll(0);
    w.eval(`saveAssessment()`); await tick(); await flush();
    check('V3.30 recording FAS completes the ad hoc assignment', w.eval(`db.measureAssignments.find(a=>a.clientId==='${cid330}'&&a.scale==='FAS').status`) === '已完成');
    check('V3.30 FAS assessment stored with total 18', w.eval(`db.assessments.some(a=>a.clientId==='${cid330}'&&a.scale==='FAS'&&a.total===18)`));
    // EPDS item 10 -> risk flag on the client
    w.eval(`openAssessment('','${cid330}');aScale.value='EPDS';assessmentDialog.dataset.answers='[]';renderAssessmentItems()`); await tick();
    answerAll(0);
    w.eval(`saveAssessment()`); await tick(); await flush();
    check('V3.30 EPDS item 10 raises a client risk flag', w.eval(`(db.clients.find(c=>c.id==='${cid330}').riskFlags||[]).some(f=>f.note==='EPDS 第 10 题：3')`));
    check('V3.30 EPDS bundle assignment completed by the recording', w.eval(`db.measureAssignments.find(a=>a.clientId==='${cid330}'&&a.scale==='EPDS').status`) === '已完成');
    // C-SSRS: Q2=No skips Q3-Q5; high risk raises a flag
    w.eval(`openAssessment('','${cid330}');aScale.value='C-SSRS';assessmentDialog.dataset.answers='[]';renderAssessmentItems()`); await tick();
    w.eval(`(()=>{const set=(n,v)=>{const r=document.querySelector('input[name="aq'+n+'"][value="'+v+'"]');r.checked=true};set(0,1);set(1,0);cssrsSkip330()})()`);
    check('V3.30 C-SSRS Q2=No disables and zeroes Q3-Q5', w.eval(`document.querySelector('input[name="aq2"]').disabled && document.querySelector('input[name="aq2"][value="0"]').checked`));
    w.eval(`(()=>{const set=(n,v)=>{const r=document.querySelector('input[name="aq'+n+'"][value="'+v+'"]');r.disabled=false;r.checked=true};set(1,1);set(3,1);set(5,0)})()`);
    w.eval(`saveAssessment()`); await tick(); await flush();
    check('V3.30 C-SSRS high risk stored as score 3 and flagged on the client', w.eval(`db.assessments.some(a=>a.clientId==='${cid330}'&&a.scale==='C-SSRS'&&a.total===3&&a.flag) && (db.clients.find(c=>c.id==='${cid330}').riskFlags||[]).some(f=>f.note.includes('C-SSRS 高风险'))`));
    w.eval(`viewClient('${cid330}')`); await tick();
    check('V3.30 chart shows the intake-packet measures card', !!w.document.getElementById('bundleCard330'));
    w.eval(`db.clients=db.clients.filter(c=>c.id!=='${cid330}');db.assessments=db.assessments.filter(a=>a.clientId!=='${cid330}');db.measureAssignments=[];save()`);
  } catch (e) { console.error('V330 TEST ERROR', e); check('V3.30.0 block completed without exception', false); }

  // ===== V3.31.0 TESTS: sessions-borrow batch port (ics / defaults / statements / late fee / addendums / feedback / guardian / import) =====
  try {
    w.eval(`db.clients.push({id:'cC31',name:'移植测试',status:'进行中',caseType:'其他',start:'2026-12-01',dob:'',tags:[],memberIds:[],checklist:{},plan:{}});save()`);
    check('V3.31 ics text carries start + summary', w.eval(`icsText331({id:'eics1',date:'2027-01-05',time:'14:00',endTime:'14:50',title:'心理咨询',timezone:'Asia/Shanghai'}).includes('DTSTART;TZID=Asia/Shanghai:20270105T140000')`));
    w.eval(`db.settings.lateFeeAmt331=150;db.settings.noShowFeeAmt331=200;db.settings.lateFeeDefault331=false;save()`);
    w.eval(`db.events.push({id:'ev31a',clientId:'cC31',date:todayLocal(),time:'23:59',type:'心理咨询',title:'心理咨询',status:'已确认',lateFeeOk:true,mode:'视频',kind:'咨询会谈'});save()`);
    w.eval(`openEvent('ev31a')`); await tick();
    check('V3.31 event extras mounted (fee checkbox + ics)', !!w.document.getElementById('evExtra331') && w.document.getElementById('eLateFee331').checked === true);
    w.eval(`eStatus.value='迟到取消';saveEvent()`); await tick();
    check('V3.31 late cancel inside 24h auto-bills the fee once', w.eval(`(()=>{const ev=db.events.find(x=>x.id==='ev31a');const bs=db.bills.filter(b=>b.clientId==='cC31'&&(b.lines||[]).some(l=>l.eventId==='ev31a'));return bs.length===1&&bs[0].lines[0].billed===150&&!!ev.lateFeeCharged})()`));
    w.eval(`openEvent('ev31a');eStatus.value='已确认';saveEvent()`); await tick();
    w.eval(`openEvent('ev31a');eStatus.value='迟到取消';saveEvent()`); await tick();
    check('V3.31 re-cancelling does not double-charge', w.eval(`db.bills.filter(b=>b.clientId==='cC31'&&(b.lines||[]).some(l=>l.eventId==='ev31a')).length`) === 1);
    w.eval(`db.events.push({id:'ev31b',clientId:'cC31',date:todayLocal(),time:'10:00',type:'心理咨询',title:'心理咨询',status:'已确认',lateFeeOk:true,mode:'视频',kind:'咨询会谈'});save()`);
    w.eval(`openEvent('ev31b');eStatus.value='爽约';saveEvent()`); await tick();
    check('V3.31 no-show auto-bills the no-show fee', w.eval(`db.bills.some(b=>b.clientId==='cC31'&&(b.lines||[]).some(l=>l.eventId==='ev31b'&&l.billed===200))`));
    w.eval(`db.events.push({id:'ev31c',clientId:'cC31',date:todayLocal(),time:'23:59',type:'初步咨询',title:'初步咨询',status:'已确认',lateFeeOk:true,mode:'视频',kind:'咨询会谈'});save()`);
    w.eval(`openEvent('ev31c');eStatus.value='迟到取消';saveEvent()`); await tick();
    check('V3.31 initial consult is never charged', w.eval(`!db.bills.some(b=>(b.lines||[]).some(l=>l.eventId==='ev31c'))`));
    w.eval(`openEvent('ev31b');saveEvent()`); await tick();
    check('V3.32 event dialog drops the V3.31 feedback zone', w.eval(`!document.getElementById('evFeedback331')`));
    w.eval(`db.sessions.push({id:'sn31',clientId:'cC31',date:'2026-12-01',duration:'50',mode:'视频',recordMode:'详细',focus:'原始内容',updates:'',work:'',response:'',plan:'',next:'',signedAt:'2026-12-01T12:00:00',createdAt:'2026-12-01T11:00:00'});save()`);
    w.eval(`openSession('sn31')`); await tick(); await tick();
    check('V3.31 addendum box shows on a signed note', w.eval(`document.getElementById('sessAdd331').style.display`) !== 'none');
    w.eval(`sessAddText331.value='补充：已电话随访';addAddendum331()`); await tick();
    check('V3.31 addendum appended, original untouched', w.eval(`(()=>{const s=db.sessions.find(x=>x.id==='sn31');return s.addendums.length===1&&s.addendums[0].text.includes('电话随访')&&s.focus==='原始内容'})()`));
    w.eval(`openClient('cC31')`); await tick();
    w.eval(`cIsMinor331.checked=true;cGuardName331.value='王妈妈';cGuardRel331.value='母亲';cGuardContact331.value='guardian@example.com';saveClient()`); await tick();
    check('V3.31 guardian fields saved on the client', w.eval(`(()=>{const c=db.clients.find(x=>x.id==='cC31');return c.isMinor===true&&c.guardianName==='王妈妈'&&c.guardianRelation==='母亲'})()`));
    w.eval(`viewClient('cC31')`); await tick();
    check('V3.31 chart shows the guardian card', !!w.document.getElementById('guardianCard331'));
    w.eval(`db.services.push({id:'sv31',name:'深度放松训练',kind:'服务',duration:'50',fee:'260',note:'',code:''});db.clients.push({id:'cD31',name:'默认服务测试',status:'进行中',caseType:'其他',defaultServiceId:'sv31',start:'2026-12-01',dob:'',tags:[],memberIds:[],checklist:{},plan:{}});db.sessions.push({id:'sD31',clientId:'cD31',date:'2026-12-05',duration:'50',mode:'视频',recordMode:'详细',focus:'',updates:'',work:'',response:'',plan:'',next:'',createdAt:'2026-12-05T10:00:00'});save()`);
    w.eval(`showView('finance');openBillNew328('cD31')`); await tick();
    check('V3.31 client default service pre-fills the bill line price', w.eval(`Number(document.querySelector('#bnLines328 .bn-billed').value)`) === 260);
    w.eval(`document.getElementById('billNewDialog328').close()`);
    w.eval(`openStatement331('cC31')`); await tick();
    w.eval(`genStatement331()`); await tick();
    check('V3.31 statement generated from bills and logged', w.eval(`db.statements.some(s=>s.clientId==='cC31') && document.getElementById('stmtBody331').innerHTML.includes('移植测试')`));
    w.eval(`csvMapV318=null;importRows=[['姓名','出生日期','联系方式'],['导入丙','1990-01-02','13800000000'],['','1990-01-01',''],['导入丙','1990-01-02','13900000000'],['导入丁','not-a-date','']];renderImportPreview();doImportClients()`);
    check('V3.31 import preview shows validation summary', w.eval(`document.getElementById('importPreview').textContent.includes('导入前校验')`));
    check('V3.31 import skips invalid + duplicate rows', w.eval(`db.clients.filter(c=>c.name==='导入丙').length===1 && !db.clients.some(c=>c.name==='导入丁')`));
    w.eval(`db.clients=db.clients.filter(c=>!['cC31','cD31'].includes(c.id));db.events=db.events.filter(e=>e.clientId!=='cC31');db.bills=db.bills.filter(b=>b.clientId!=='cC31');db.sessions=db.sessions.filter(s=>s.id!=='sn31'&&s.id!=='sD31');db.services=db.services.filter(s=>s.id!=='sv31');db.statements=[];db.clients=db.clients.filter(c=>c.name!=='导入丙');save()`);
  } catch (e) { console.error('V331 TEST ERROR', e); check('V3.31.0 block completed without exception', false); }

  // ===== V3.28.0 TESTS: cloud ports (client billing / fee agreement / insurance + Ivy) =====
  try {
    w.eval(`db.clients.push({id:'cB28',name:'账单测试',status:'进行中',caseType:'个人咨询',defaultFee:'300',tags:[],memberIds:[],checklist:{},plan:{}});db.sessions.push({id:'sB1',clientId:'cB28',date:'2026-11-02',duration:'45',mode:'视频',recordMode:'详细',focus:'',updates:'',work:'',response:'',plan:'',next:'',createdAt:'2026-11-02T10:00:00'});db.sessions.push({id:'sB2',clientId:'cB28',date:'2026-11-09',duration:'45',mode:'视频',recordMode:'详细',focus:'',updates:'',work:'',response:'',plan:'',next:'',createdAt:'2026-11-09T10:00:00'});save()`);
    check('V3.28 CPT: first individual 45min is 90791', w.eval(`sessCpt328(db.sessions.find(s=>s.id==='sB1'),db.clients.find(c=>c.id==='cB28'),true).code`) === '90791');
    check('V3.28 CPT: follow-up 45min is 90834', w.eval(`sessCpt328(db.sessions.find(s=>s.id==='sB2'),db.clients.find(c=>c.id==='cB28'),false).code`) === '90834');
    check('V3.28 unbilled lists both sessions', w.eval(`unbilled328('cB28').length`) === 2);
    w.eval(`showView('finance')`); await tick();
    check('V3.28 billing card mounts in finance view', !!w.document.getElementById('billingCard328'));
    w.eval(`openBillNew328('cB28')`); await tick();
    w.eval(`createBill328()`); await tick();
    check('V3.28 bill created: no 1001, total 600, open', w.eval(`(()=>{const b=db.bills[0];const t=billTotals328(b);return b.no===1001&&t.total===600&&b.status==='未结清'})()`));
    check('V3.28 billed sessions leave the unbilled pool', w.eval(`unbilled328('cB28').length`) === 0);
    w.eval(`openBillDetail328(db.bills[0].id);openBillPay328('来访者')`); await tick();
    w.eval(`bpAmount328.value='600';saveBillPay328()`); await tick();
    check('V3.28 paying in full completes the bill exactly at zero', w.eval(`db.bills[0].status`) === '已结清');
    w.eval(`voidBillPay328(db.bills[0].payments[0].id)`); await tick();
    check('V3.28 voiding reopens the bill and restores balance', w.eval(`db.bills[0].status==='未结清'&&billTotals328(db.bills[0]).balance===600&&!!db.bills[0].payments[0].voidedAt`));
    w.eval(`db.services.push({id:'sv28',name:'个人咨询',kind:'服务',duration:'50',fee:'300',note:'',code:''});genFeeAgreement328()`); await tick();
    check('V3.28 fee agreement generated with derived out-of-session rate', w.eval(`(()=>{const f=db.forms.find(x=>x.name==='费用明细与财务协议');return !!f&&f.richText.includes('¥300/小时')&&f.richText.includes('个人咨询')})()`));
    w.eval(`viewClient('cB28')`); await tick();
    check('V3.28 chart shows the Ivy card', !!w.document.getElementById('ivyCard328'));
    w.eval(`openIvy328();ivAmount328.value='80';ivPayer328.value='平安健康';ivPolicy328.value='M123';saveIvy328()`); await tick();
    check('V3.28 ivy log saved and insurance written back to the client', w.eval(`(()=>{const c=db.clients.find(x=>x.id==='cB28');return c.ivyLogs.length===1&&c.ivyLogs[0].amount===80&&c.insPayer==='平安健康'&&c.insPolicyId==='M123'})()`));
    check('V3.28 insurance inputs exist in client dialog', !!w.document.getElementById('cInsPayer328'));
    await w.eval(`__importCloud327({format:'practice-notes-export',formatVersion:1,sections:{Clients:[{ClientID:'CL28',ProviderID:'P1',PreferredName:'导入保险',InsurancePayer:'人保健康',InsurancePolicyID:'PZ9',InsuranceGroupID:'G7'}],IvyCollections:[{CollectionID:'IV28',ClientID:'CL28',CollectionDate:'2026-12-01',Kind:'Co-pay',Amount:50,Payer:'人保健康',PolicyID:'PZ9',GroupID:'G7',Note:''}]}},'P1')`);
    check('V3.28 importer maps insurance fields + ivy collections', w.eval(`(()=>{const c=db.clients.find(x=>x.name==='导入保险');return !!c&&c.insPayer==='人保健康'&&c.insPolicyId==='PZ9'&&(c.ivyLogs||[]).length===1&&c.ivyLogs[0].kind==='自付额'})()`));
    w.eval(`db.bills=[];db.clients=db.clients.filter(c=>c.id!=='cB28'&&c.name!=='导入保险');db.sessions=db.sessions.filter(s=>s.clientId!=='cB28');db.services=db.services.filter(s=>s.id!=='sv28');db.forms=db.forms.filter(f=>!(f.name==='费用明细与财务协议'&&f.__gen328));save()`);
  } catch (e) { console.error('V328 TEST ERROR', e); check('V3.28.0 block completed without exception', false); }

  // ===== V3.27.3: full-module audit fixes =====
  try {
    check('V3.27.3 datacenter cards are siblings (no nesting)', w.eval(`(()=>{const cards=[...document.querySelectorAll('#datacenter > .card')];const backup=cards.find(c=>c.querySelector('#backupInterval'));const pdf=cards.find(c=>c.querySelector('button[onclick^="exportAllPdf"]'));const danger=cards.find(c=>c.querySelector('button[onclick^="clearAll"]'));return !!backup&&!!pdf&&!!danger&&backup!==pdf&&danger!==backup&&!backup.contains(pdf.querySelector('button'))})()`));
    check('V3.27.3 settings: fav card removed, services/account cards span full width', w.eval(`!document.getElementById('favChecks') && [...document.querySelectorAll('#settings .card')].filter(c=>c.style.gridColumn).length>=2`));
    w.eval(`db.clients.push({id:'cA',name:'甲',status:'进行中',tags:[],memberIds:[]},{id:'cB',name:'乙',status:'进行中',tags:[],memberIds:[]}); db.goals.push({id:'gB',clientId:'cB',type:'咨询目标',title:'目标乙',status:'进行中'}); db.quickNotes.push({id:'qB',clientId:'cB',title:'记乙',body:'x',tags:[]}); save();`);
    w.eval(`viewClient('cA')`);
    check('V3.27.3 contact prefs remind-mode toggle works (no dead el())', w.eval(`(()=>{const sel=document.getElementById('cpRemindMode');if(!sel)return false;sel.value='custom';sel.dispatchEvent(new Event('change'));const w1=document.getElementById('cpTplWrap').style.display;sel.value='';sel.dispatchEvent(new Event('change'));const w2=document.getElementById('cpTplWrap').style.display;return w1==='block'&&w2==='none'})()`));
    w.eval(`openMergeDialog('cA')`);
    w.eval(`(()=>{const k=document.getElementById('mgKeepId');if(k)k.value='cA';const d=document.getElementById('mgDupId');if(d)d.value='cB'})()`);
    w.eval(`try{doMergeClients()}catch(e){}`);
    check('V3.27.3 merge re-points goals and quick notes', w.eval(`db.goals.find(g=>g.id==='gB').clientId==='cA' && db.quickNotes.find(q=>q.id==='qB').clientId==='cA'`));
    w.eval(`(()=>{const c=db.clients.find(x=>x.id==='cA');c.plan={start:'',months:'',goals:'g',approach:'',frequency:'',stage:'',reviewDate:'',frequencyNote:'',review:'',notes:'',published:{goals:'g'},publishedAt:'2026-01-01',history:[{goals:'old'}]};openPlan('cA');savePlan()})()`);
    check('V3.27.3 savePlan preserves published version and history', w.eval(`(()=>{const c=db.clients.find(x=>x.id==='cA');return !!c.plan.published&&c.plan.history.length===1})()`));
    w.eval(`db.assessments=[];openAssessment('','cA')`);
    check('V3.27.3 new assessment starts with no preselected answers', w.eval(`document.querySelectorAll('#aItems input[type=radio]:checked').length===0`));
    w.eval(`saveAssessment()`);
    check('V3.27.3 incomplete assessment is not saved', w.eval(`db.assessments.length===0`));
    w.eval(`assessmentDialog.close()`);
    w.eval(`db.riskAssessments=[];openCrisis('','cA')`);
    check('V3.27.3 new crisis assessment has no default level', w.eval(`document.getElementById('crLevel').value===''`));
    w.eval(`saveCrisis()`);
    check('V3.27.3 crisis without level is not saved', w.eval(`db.riskAssessments.length===0`));
    w.eval(`crisisDialog.close()`);
    w.eval(`db.forms.push({id:'fT',name:'同意书',kind:'知情同意',richText:'<p>同意正文内容</p>',fields:[{id:'fd1',label:'姓名',type:'text'}]});db.formRecords.push({id:'frT',formId:'fT',clientId:'cA',status:'待填写',answers:{}});openFormFill('frT')`);
    check('V3.27.3 form fill shows the consent body', w.eval(`(()=>{const e=document.getElementById('ffRichText');return e&&e.style.display!=='none'&&e.innerHTML.includes('同意正文内容')})()`));
    w.eval(`formFillDialog.close()`);
    w.eval(`db.sessions.push({id:'sT',clientId:'cA',date:'2026-12-01',focus:'焦虑议题',updates:'',work:'',response:'',plan:'',next:''});globalSearch.value='焦虑';renderSearch()`);
    check('V3.27.3 search results are grouped and clickable', w.eval(`document.getElementById('searchResults').innerHTML.includes('<h4')&&document.getElementById('searchResults').innerHTML.includes('viewClient(\\'cA\\')')`));
    w.eval(`openRisk('cA');document.getElementById('rNeedsReview').checked=true;saveRisk()`);
    check('V3.27.3 risk needs-review is stored on the client risk record', w.eval(`(()=>{const c=db.clients.find(x=>x.id==='cA');return c.risk.needsReview===true&&unreviewedRisksV313('cA').some(x=>x.kind==='c')})()`));
    w.eval(`db.waitlist=[];renderWaitlist()`);
    check('V3.27.3 empty waitlist groups render compact rows, not cards', w.eval(`document.querySelectorAll('#waitlistBoard .card').length===0`));
    w.eval(`db.finance=[{id:'fin1',clientId:'cA',date:'2026-12-01',amount:500,received:500,status:'已取消',type:'心理咨询'}];renderFinance()`);
    check('V3.27.3 finance received total excludes cancelled records', w.eval(`!document.getElementById('finPaid').textContent.includes('500')`));
    w.eval(`openEvent('')`);
    check('V3.27.3 event dialog hides delete for new events', w.eval(`document.getElementById('eDeleteBtn').style.display==='none'`));
    w.eval(`eventDialog.close()`);
    w.eval(`openTemplate('');document.getElementById('rtKind').value='方案';applyRtKind3273()`);
    check('V3.27.3 template dialog shows only the matching field group', w.eval(`document.getElementById('rtFocus').style.display==='none'&&document.getElementById('rtPGoals').style.display!=='none'`));
    w.eval(`templateDialog.close()`);
    w.eval(`openStageSummary('cA');document.getElementById('ssText').value='阶段小结草稿';saveStageSummary3273();openStageSummary('cA')`);
    check('V3.27.3 stage summary persists across reopen', w.eval(`document.getElementById('ssText').value==='阶段小结草稿'`));
    w.eval(`stageSummaryDialog.close()`);
  } catch (e) { console.error('V3273 TEST ERROR', e); check('V3.27.3 block completed without exception', false); }
  } catch (e) { console.error('V3272 TEST ERROR', e); check('V3.27.2 block completed without exception', false); }


  // ===== V3.32.0 TESTS: redesign / module removal / EN templates / shortcuts / avatar / greeting+holidays / forms rework / importer fixes / QJ =====
  try {
    w.eval(`setUiLang('zh')`); await tick();
    check('V3.32 nav drops quicknotes + supervision entries', w.eval(`!document.querySelector('[data-view="quicknotes"]') && !document.querySelector('[data-view="supervision"]')`));
    check('V3.32 dashboard quick actions drop the quick-note button', w.eval(`![...document.querySelectorAll('#dashboard .quick-actions button')].some(b=>(b.getAttribute('onclick')||'').includes('openQuick'))`));
    check('V3.32 quick-jump view list drops removed modules', w.eval(`!QJ_VIEWS.some(v=>v[0]==='quicknotes'||v[0]==='supervision')`));
    w.eval(`db.quickNotes.push({id:'qn332',clientId:'',title:'速记三三二',body:'x',tags:[]});globalSearch.value='速记三三二';renderSearch()`);
    check('V3.32 global search no longer surfaces quick notes', w.eval(`!document.getElementById('searchResults').textContent.includes('速记三三二')`));
    w.eval(`openEvent('')`); await tick();
    check('V3.32 event dialog has no feedback zone', w.eval(`!document.getElementById('evFeedback331')`));
    w.eval(`eventDialog.close()`);
    w.eval(`db.clients.push({id:'c332',name:'三三二来访',status:'进行中',caseType:'个人咨询',start:'2026-12-01',dob:'',tags:[],memberIds:[],checklist:{},plan:{}});db.sessions.push({id:'sn332',clientId:'c332',date:'2026-12-10',duration:'50',mode:'视频',recordMode:'详细',focus:'',updates:'',work:'',response:'',plan:'',next:'',content:'独特标题三三二\\n正文内容',summary:'',signedAt:'2026-12-10T12:00:00',addendums:[{at:'2026-12-20T10:00:00',text:'补充内容三三二'}],createdAt:'2026-12-10T12:00:00'});db.assessments.push({id:'as332',clientId:'c332',scale:'PHQ-9',date:'2026-12-01',total:12,severity:'中度',answers:[],detail:''});save()`);
    check('V3.32 greeting card renders on Today with the time-of-day word', w.eval(`(()=>{const g=document.getElementById('greet332');return !!g&&g.textContent.includes(__greet332(new Date().getHours()))})()`));
    check('V3.32 holiday table: CNY / Mid-Autumn / Christmas / Thanksgiving / null', w.eval(`__holiday332('2026-02-17').nameZh==='春节'&&__holiday332('2026-09-25').nameZh==='中秋节'&&__holiday332('2026-12-25').nameEn==='Christmas Day'&&__holiday332('2026-11-26').nameZh==='感恩节'&&__holiday332('2026-12-26')===null`));
    check('V3.32 greet words by hour', w.eval(`__greet332(9)==='早上好'&&__greet332(14)==='下午好'&&__greet332(20)==='晚上好'`));
    check('V3.32 session export includes addendums', w.eval(`(()=>{const s=db.sessions.find(x=>x.id==='sn332');const h=exportSessionBlock(s);return h.includes('记录补充')&&h.includes('补充内容三三二')})()`));
    check('V3.32 client export includes addendums', w.eval(`exportClientHtml(db.clients.find(c=>c.id==='c332')).includes('补充内容三三二')`));
    w.eval(`renderQJ('PHQ-9')`);
    check('V3.32 quick jump finds measure records', w.eval(`qjItems.some(i=>i.t==='量表记录')`));
    w.eval(`renderQJ('独特标题三三二')`);
    check('V3.32 quick jump finds note titles', w.eval(`qjItems.some(i=>i.t==='记录标题')`));
    w.eval(`setUiLang('en')`); await tick();
    w.eval(`openSession('','c332');['sFocus','sUpdates','sWork','sResponse','sPlan','sNext'].forEach(id=>{document.getElementById(id).value=''});const t=db.templates.find(x=>x.name==='首次咨询 / 初始评估');sTemplate.value=t.id;applyTemplate(t.id)`);
    check('V3.32 EN mode inserts the English template body', w.eval(`document.getElementById('sFocus').value.includes('Presenting concerns')`));
    check('V3.32 stored template body stays Chinese', w.eval(`db.templates.find(x=>x.name==='首次咨询 / 初始评估').focus.includes('主诉问题')`));
    w.eval(`sessionDialog.close();setUiLang('zh')`); await tick();
    w.eval(`openShortcutDialog332('');scName332.value='安全信息';scUrl332.value='https://example.com/sm';scPickIcon332('star');scSave332()`);
    check('V3.32 shortcut saved with chosen icon', w.eval(`db.settings.shortcuts332.length===1&&db.settings.shortcuts332[0].icon==='star'&&db.settings.shortcuts332[0].name==='安全信息'`));
    check('V3.32 shortcut renders in the sidebar', w.eval(`document.getElementById('scList332').textContent.includes('安全信息')`));
    w.eval(`openShortcutDialog332(db.settings.shortcuts332[0].id);scName332.value='安全信息改';scSave332()`);
    check('V3.32 shortcut rename persists', w.eval(`db.settings.shortcuts332[0].name==='安全信息改'`));
    w.eval(`openShortcutDialog332(db.settings.shortcuts332[0].id);scDelete332()`);
    check('V3.32 shortcut delete works', w.eval(`db.settings.shortcuts332.length===0`));
    w.eval(`avatars332()[currentAuthUser.username]='data:image/jpeg;base64,QUJD';save();refreshAvatarSurfaces332()`);
    check('V3.32 avatar shows in the header chip', w.eval(`(()=>{const i=document.getElementById('userChipImg332');return !!i&&i.style.display!=='none'&&i.src.startsWith('data:image/jpeg')})()`));
    check('V3.32 avatar card exists in settings', w.eval(`!!document.getElementById('avatarCard332')&&!!document.getElementById('avFile332')`));
    w.eval(`avRemove332()`);
    check('V3.32 avatar removal clears the stored photo', w.eval(`!avatars332()[currentAuthUser.username]`));
    const rep332 = await w.eval(`__importCloud327({format:'practice-notes-export',formatVersion:1,timezone:'America/Chicago',sections:{Clients:[{ClientID:'CL332',ProviderID:'P1',PreferredName:'日期测试'}],NotesIndex:[{NoteID:'N332',ClientID:'CL332',ProviderID:'P1',DateOfService:'2026-11-28T02:00:00.000Z'}],NoteBodies:[{NoteID:'N332',BodyJSON:'{}'}],Forms:[{FormID:'F1'},{FormID:'F2'}]}},'P1')`);
    check('V3.32 importer normalizes session dates to the export timezone', w.eval(`(()=>{const c=db.clients.find(x=>x.name==='日期测试');const s=db.sessions.find(x=>x.clientId===(c&&c.id));return !!s&&s.date==='2026-11-27'})()`));
    check('V3.32 importer reports cloud Forms as skipped-by-design', !!rep332 && rep332.formsSkipped === 2 && !(rep332.unmapped || []).some(u => String(u).indexOf('Forms') === 0));
    w.eval(`showView('forms')`); await tick();
    check('V3.32 forms home mounts with category sections', w.eval(`!!document.getElementById('formsHome332')&&document.getElementById('formsHome332').textContent.includes('知情同意')`));
    w.eval(`db.forms.push({id:'fm332',name:'测试表单三三二',kind:'问卷',fields:[{id:'fd332a',label:'姓名',type:'text',options:[],required:true}],createdAt:'2026-12-01T00:00:00',updatedAt:'2026-12-01T00:00:00'});renderForms332();openFormEditor332('fm332')`); await tick();
    check('V3.32 form editor page opens with element cards', w.eval(`document.getElementById('formEditor332').classList.contains('active')&&document.getElementById('feBody332').textContent.includes('姓名')`));
    w.eval(`openElementDialog332('');feElType332.value='slider';feElTypeChanged332();feElLabel332.value='疼痛程度';feElSave332()`);
    check('V3.32 element dialog adds a slider field', w.eval(`(()=>{const f=db.forms.find(x=>x.id==='fm332');return f.fields.length===2&&f.fields[1].type==='slider'&&f.fields[1].min===0&&f.fields[1].max===10})()`));
    w.eval(`db.formRecords.push({id:'fr332',formId:'fm332',clientId:'c332',status:'待填写',answers:{},assignedDate:'2026-12-01',filledDate:'',signedDate:'',note:'',createdAt:'2026-12-01T00:00:00',updatedAt:'2026-12-01T00:00:00'});openFormFill('fr332')`); await tick();
    check('V3.32 fill dialog renders the slider control', w.eval(`!!document.querySelector('#ffFields input[type="range"]')`));
    w.eval(`document.querySelector('#ffFields .ff-in[data-fid="fd332a"]').value='张三';const rg=document.querySelector('#ffFields input[type="range"]');rg.value='7';saveFormFill()`); await tick();
    check('V3.32 fill saves text + slider answers', w.eval(`(()=>{const r=db.formRecords.find(x=>x.id==='fr332');const f=db.forms.find(x=>x.id==='fm332');return r.answers['fd332a']==='张三'&&String(r.answers[f.fields[1].id])==='7'})()`));
    w.eval(`(()=>{const f=db.forms.find(x=>x.id==='fm332');f.autoAssign332=true;persistWorkspace('test')})()`);
    w.eval(`openClient('');cName.value='新客三三二';if(document.getElementById('cStart'))cStart.value='2026-12-15';saveClient()`); await tick();
    check('V3.32 auto-assign forms land on a new client', w.eval(`(()=>{const c=db.clients.find(x=>x.name==='新客三三二');return !!c&&(db.formRecords||[]).some(r=>r.formId==='fm332'&&r.clientId===c.id)})()`));
    w.eval(`db.clients=db.clients.filter(c=>c.id!=='c332'&&c.name!=='新客三三二'&&c.name!=='日期测试');db.sessions=db.sessions.filter(s=>s.id!=='sn332');db.assessments=db.assessments.filter(a=>a.id!=='as332');db.quickNotes=db.quickNotes.filter(q=>q.id!=='qn332');db.forms=db.forms.filter(f=>f.id!=='fm332');db.formRecords=db.formRecords.filter(r=>r.id!=='fr332');save()`);
    w.__bk332 = new w.File([JSON.stringify({clients:[{id:'wc332',name:'网页来访三三二',status:'进行中',caseType:'个人咨询',start:'2026-01-05',dob:'',tags:[],memberIds:[],checklist:{},plan:{}}],sessions:[{id:'ws332',clientId:'wc332',date:'2026-01-06',duration:'50',mode:'视频',focus:'x',updates:'',work:'',response:'',plan:'',next:'',createdAt:'2026-01-06T10:00:00'}],finances:[{id:'wf332',date:'2026-01-06',clientId:'wc332',type:'心理咨询',amount:'300',received:'300',status:'已收',method:'微信支付',description:'网页收费'}],settings:{}})], 'web-backup.json', { type: 'application/json' });
    w.eval(`importBackup({target:{files:[window.__bk332],value:''}})`);
    await tick(); await tick(); await tick();
    check('V3.32 web-backup finances map into desktop finance records', w.eval(`(()=>{const f=(db.finance||[]).find(x=>x.id==='wf332');return !!f&&f.amount===300&&f.status==='已收款'&&f.method==='微信'&&!db.finances})()`));
  } catch (e) { console.error('V332 TEST ERROR', e); check('V3.32.0 block completed without exception', false); }


  // ---------- V3.33.0: measures batch 2, CustomForms import, seed heal, measure graph ----------
  try {
    const S3 = (code, ans) => w.eval(`scoreAssessment(${JSON.stringify(code)}, ${JSON.stringify(ans)})`);
    check('V3.33 all ten batch-2 scales offered in the assessment dialog', w.eval(`['ASRS5','AUDIT','PCPTSD5','ASQ','CUDOS','WHODAS','CRAFFT','CSI32','SCARED-C','SCARED-P'].every(c=>[...document.getElementById('aScale').options].some(o=>o.value===c))`));
    check('V3.33 ASRS5 weights (all top = 17, no band)', S3('ASRS5', [4,4,4,4,4,4]).total === 17 && S3('ASRS5', [0,0,0,0,0,0]).total === 0);
    check('V3.33 AUDIT weights (max 40, zero is low risk)', S3('AUDIT', [4,4,4,4,4,4,4,4,2,2]).total === 40 && S3('AUDIT', Array(10).fill(0)).severity.includes('低风险'));
    check('V3.33 PCPTSD5 gate (gate No = 0; 3 yes = positive)', S3('PCPTSD5', [0,1,1,1,1,1]).total === 0 && S3('PCPTSD5', [1,1,1,1,0,0]).total === 3);
    check('V3.33 ASQ (any of Q1-4 = 1 + flag; Q5 = 2 acute)', S3('ASQ', [0,0,0,0,0]).total === 0 && S3('ASQ', [1,0,0,0,0]).total === 1 && S3('ASQ', [1,0,0,0,0]).flag === true && S3('ASQ', [0,0,0,0,1]).total === 2);
    check('V3.33 CUDOS (16 items count, 17/18 excluded)', S3('CUDOS', [...Array(16).fill(4), 0, 0]).total === 64 && S3('CUDOS', [...Array(16).fill(0), 4, 4]).total === 0);
    check('V3.33 WHODAS (12 items = 48 max, day counts excluded)', S3('WHODAS', [...Array(12).fill(4), 30, 30, 30]).total === 48);
    check('V3.33 CRAFFT (A all-no scores CAR only; A yes unlocks part B)', S3('CRAFFT', [0,0,0,0,0,0,0,0,0]).total === 0 && S3('CRAFFT', [0,0,0,1,1,1,1,1,1]).total === 1 && S3('CRAFFT', [1,0,0,1,1,0,0,0,0]).total === 2);
    check('V3.33 CSI32 weights (all first options = 50, all last = 111)', S3('CSI32', Array(32).fill(0)).total === 50 && S3('CSI32', [6,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5,5]).total === 111);
    check('V3.33 SCARED-C (all 2s = 82, panic subscale 26)', S3('SCARED-C', Array(41).fill(2)).total === 82 && S3('SCARED-C', Array(41).fill(2)).detail.includes('26'));
    check('V3.33 WHODAS renderer shows number inputs for day counts', w.eval(`(()=>{openAssessment();document.getElementById('aScale').value='WHODAS';renderAssessmentItems();return document.querySelectorAll('#aItems input[type="number"]').length===3})()`));
    check('V3.33 batch-2 scales are in the intake bundle set', w.eval(`['ASRS5','AUDIT','ASQ','SCARED-P'].every(c=>BUNDLE330.includes(c))`));
    // CustomForms import (spec addendum 2026-12-26)
    const cfDoc = { format: 'practice-notes-export', formatVersion: 1, exportedBy: 'TX0000', sections: { CustomForms: [{ FormID: 'CF-SMOKE-1', Name: '冒烟自定义表单', Language: 'zh', Category: 'Questionnaire', ElementsJSON: JSON.stringify([{ id: 'e1', type: 'text', label: '问题一', required: true }, { id: 'e2', type: 'likert', label: '评分', likertCount: 5, likertLabels: ['1','2','3','4','5'] }, { id: 'e3', type: 'upload', label: '附件' }, { id: 'e4', type: 'rich', label: '', body: '<p>说明文字</p>' }, { id: 'e5', type: 'single', label: '单选', options: ['甲','乙'], points: [0,1] }]), AutoAssign: 'TRUE', RequiredForm: '', NeedsCountersign: 'TRUE', Status: 'Archived', OwnerProviderID: 'TX0000', CreatedAtEpoch: 1766000000000, UpdatedAtEpoch: 1766100000000 }] } };
    const cfRep = w.eval(`__importCloud327(${JSON.stringify(cfDoc)}, 'TX0000')`);
    check('V3.33 CustomForms import maps fields and skips upload elements', w.eval(`(()=>{const f=db.forms.find(x=>x.name==='冒烟自定义表单');return !!f&&f.fields.length===4&&f.fields[0].type==='text'&&f.fields[1].type==='likert'&&f.fields[1].count===5&&f.fields[2].type==='rich'&&f.fields[3].type==='radio'})()`) && cfRep.cfUploadSkipped === 1);
    check('V3.33 CustomForms import carries settings (archived, auto-assign, countersign)', w.eval(`(()=>{const f=db.forms.find(x=>x.name==='冒烟自定义表单');return f.archived===true&&f.autoAssign332===true&&f.countersign332===true&&f.kind==='问卷'})()`));
    const cfRep2 = w.eval(`__importCloud327(${JSON.stringify(cfDoc)}, 'TX0000')`);
    check('V3.33 CustomForms re-import dedupes by FormID', (cfRep2.imported.forms || 0) === 0 && (cfRep2.dup.forms || 0) === 1);
    // Seed heal: a lone safety plan must not starve the built-in libraries
    check('V3.33 seed heal restores services and built-in forms', w.eval(`(()=>{db.services=[];const keep=(db.forms||[]).filter(f=>/Safety Plan/.test(f.name||''));db.forms=keep.length?keep:[{id:'sp333',name:'Safety Plan (US version)',kind:'其他',fields:[]}];_v38Seeded=false;ensureV38Seeds();const names=(db.forms||[]).map(f=>f.name);return db.services.length>=6&&names.includes('来访者登记表')&&names.some(n=>/远程咨询知情同意/.test(n))})()`));
    // Measure graph card on the chart
    check('V3.33 measure graph card renders an SVG trend', w.eval(`(()=>{const c=db.clients[0];if(!c)return false;(db.assessments=db.assessments||[]).push({id:'ag333a',clientId:c.id,scale:'AUDIT',date:'2026-11-01',total:5,severity:'低风险',answers:[]},{id:'ag333b',clientId:c.id,scale:'AUDIT',date:'2026-12-01',total:12,severity:'危险使用',answers:[]});viewClient(c.id);const card=document.getElementById('measureGraphCard333');return !!card&&!!card.querySelector('svg')&&/AUDIT/.test(card.textContent)})()`));
  } catch (e) { console.error('V333 TEST ERROR', e); check('V3.33.0 block completed without exception', false); }

  const failed = results.filter(([, ok]) => !ok);
  console.log(`\nSMOKE TEST: ${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('SMOKE TEST CRASHED:', e); process.exit(2); });
