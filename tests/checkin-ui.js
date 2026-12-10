'use strict';
/*
 * Door check-in, in a REAL browser. A fake camera plays a video of a real ticket QR code; the page decodes it and
 * calls the (simulated) server. Supabase and /api/checkin are simulated; the camera, QR decoding and screens are real.
 *   NODE_PATH=/opt/npm-tools/node_modules node tests/checkin-ui.js
 */
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert/strict');
const { chromium } = require('playwright'); const QRCode = require('qrcode'); const { PNG } = require('pngjs');
const ROOT = path.join(__dirname, '..'); const SHOTS = process.env.SHOTS || '/tmp/shots'; fs.mkdirSync(SHOTS, { recursive: true });
const PORT = 4179, EV_A = '11111111-1111-4111-8111-111111111111', EV_B = '44444444-4444-4444-8444-444444444444';
const CODE = 'a1b2c3d4e5f60718293a4b5c6d7e8f90', TICKET_URL = 'http://localhost:' + PORT + '/ticket.html?t=' + CODE;

/* ---- a video file of the QR code, for Chromium's fake camera (YUV4MPEG2) ---- */
async function makeVideo(text, file) {
  const W = 640, H = 480, Q = 400; const qr = PNG.sync.read(await QRCode.toBuffer(text, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: Q }));
  const Y = Buffer.alloc(W * H, 235), U = Buffer.alloc(W * H / 4, 128), V = Buffer.alloc(W * H / 4, 128);
  const ox = (W - qr.width) >> 1, oy = (H - qr.height) >> 1;
  for (let y = 0; y < qr.height; y++) for (let x = 0; x < qr.width; x++) { const i = (y * qr.width + x) * 4; const r = qr.data[i], g = qr.data[i + 1], b = qr.data[i + 2]; Y[(oy + y) * W + ox + x] = Math.max(16, Math.min(235, Math.round(16 + 0.257 * r + 0.504 * g + 0.098 * b))); }
  const frames = []; for (let f = 0; f < 10; f++) frames.push(Buffer.from('FRAME\n'), Y, U, V);
  fs.writeFileSync(file, Buffer.concat([Buffer.from('YUV4MPEG2 W' + W + ' H' + H + ' F10:1 Ip A1:1 C420jpeg\n'), ...frames]));
}

/* ---- simulated Supabase (browser side) ---- */
const STUB = `(function(){var C=window.__CFG;window.__streams=[];
 var og=navigator.mediaDevices&&navigator.mediaDevices.getUserMedia?navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices):null;
 if(navigator.mediaDevices){navigator.mediaDevices.getUserMedia=function(c){ if(C.cameraError){var e=new Error('x');e.name=C.cameraError;return Promise.reject(e);} return og(c).then(function(s){window.__streams.push(s);return s;}); };}
 if(C.fakeDetector){window.BarcodeDetector=function(){};window.BarcodeDetector.getSupportedFormats=function(){return Promise.resolve(['qr_code']);};window.BarcodeDetector.prototype.detect=function(v){window.__detectorSawVideo=v&&v.tagName==='VIDEO'&&v.videoWidth>0;return Promise.resolve(v.videoWidth?[{rawValue:C.fakeDetector}]:[]);};}
 function B(t){var f=[],op='select',one=false,b={select:function(){return b;},eq:function(k,v){f.push(function(r){return String(r[k])===String(v);});return b;},in:function(k,a){f.push(function(r){return a.indexOf(r[k])>-1;});return b;},order:function(){return b;},range:function(){return b;},limit:function(){return b;},maybeSingle:function(){one=true;return b;},then:function(a,c){return Promise.resolve(run()).then(a,c);}};
  function run(){var rows=(C.tables[t]||[]).filter(function(r){return f.every(function(x){return x(r);});});if(t==='admin_users')rows=rows.filter(function(r){return r.user_id===C.userId;});if(t==='admin_scopes')rows=[];return one?{data:rows[0]||null,error:null}:{data:rows,error:null,count:rows.length};}return b;}
 window.supabase={createClient:function(){return{from:B,rpc:function(){return Promise.resolve({data:true,error:null});},auth:{signInWithPassword:function(){return Promise.resolve({data:{user:{id:C.userId,email:C.email}},error:null});},getSession:function(){return Promise.resolve({data:{session:{access_token:'tok-'+C.role+'-aaaaaaaaaaaaaaaaaaaa',user:{id:C.userId,email:C.email}}}});},signOut:function(){return Promise.resolve({});},onAuthStateChange:function(){},updateUser:function(){return Promise.resolve({error:null});}},storage:{from:function(){return{list:function(){return Promise.resolve({data:[],error:null});},getPublicUrl:function(){return{data:{publicUrl:''}};}};}}};}};
})();`;
const cfg = (role, extra) => Object.assign({ role, userId: 'u-1', email: role + '@x.test', tables: { admin_users: [{ user_id: 'u-1', role, scope_all: role === 'super_admin', email: role + '@x.test', full_name: 'Tester' }], events: [], editions: [], registrations: [], checkins: [], announcements: [], site_settings: [] } }, extra || {});

let failures = 0; const log = (ok, n, x) => { console.log((ok ? 'ok   ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!ok) failures++; };
async function check(n, fn) { try { await fn(); log(true, n); } catch (e) { log(false, n, String(e.message).split('\n')[0]); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const video = '/tmp/lr_qr.y4m'; await makeVideo(TICKET_URL, video);
  const mime = { '.html': 'text/html', '.js': 'text/javascript' };
  const server = http.createServer((q, r) => { let p = decodeURIComponent(q.url.split('?')[0]); if (p.endsWith('/')) p += 'index.html'; const f = path.join(ROOT, p); if (!f.startsWith(ROOT) || !fs.existsSync(f)) { r.statusCode = 404; return r.end(); } r.setHeader('Content-Type', mime[path.extname(f)] || 'text/plain'); r.end(fs.readFileSync(f)); }).listen(PORT);
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-video-capture=' + video] });
  const JSQR = fs.readFileSync(path.join(ROOT, 'node_modules/jsqr/dist/jsQR.js'), 'utf8');

  async function open(config, api, size) {
    const ctx = await browser.newContext({ viewport: size || { width: 390, height: 844 }, permissions: ['camera'] }); const calls = []; const state = { calls, jsqrLoaded: 0 };
    await ctx.route('**/jsqr@1.4.0/dist/jsQR.js', (r) => { state.jsqrLoaded++; r.fulfill({ contentType: 'text/javascript', body: JSQR }); });
    await ctx.route('https://cdn.jsdelivr.net/npm/@supabase/**', (r) => r.fulfill({ contentType: 'text/javascript', body: 'window.__cdn=1;' }));
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await ctx.route('**/api/checkin', async (r) => { const body = JSON.parse(r.request().postData() || '{}'); calls.push({ body, auth: r.request().headers()['authorization'], at: Date.now() });
      if (api === 'offline') return r.abort('connectionfailed'); const out = await api(body, calls); r.fulfill({ status: out.status || 200, contentType: 'application/json', body: JSON.stringify(out.json) }); });
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(e.message)); page.on('dialog', (d) => d.accept());
    await page.addInitScript('window.__CFG=' + JSON.stringify(config) + ';' + STUB);
    await page.goto('http://localhost:' + PORT + '/admin/'); await page.waitForSelector('#app:not(.hidden)', { timeout: 8000 }); page.errors = errors; page.state = state; page.ctx = ctx; return page;
  }
  const PROGS = [{ type: 'event', id: EV_A, title: 'Campus Tour 2027', date: '2027-03-14' }, { type: 'event', id: EV_B, title: 'Webinar B', date: null }];
  let seen = new Set();
  const defaultApi = async (b) => {
    if (b.action === 'programmes') return { json: { ok: true, programmes: PROGS } };
    if (b.action === 'stats') return { json: { ok: true, result: 'ok', confirmed: 120, checked_in: seen.size, recent: [...seen].map((n) => ({ full_name: 'Ada Obi', registration_number: 'LRCT-001', checked_in_at: new Date().toISOString() })) } };
    if (b.action === 'scan') { const first = !seen.has(b.code); seen.add(b.code); return { json: { ok: true, result: first ? 'checked_in' : 'already_checked_in', full_name: 'Ada Obi', registration_number: 'LRCT-001', status: 'paid', programme: 'Campus Tour 2027', checked_in_at: new Date(Date.now() - 65000).toISOString(), checked_in_by: 'door1@x.test', method: 'qr', counts: { confirmed: 120, checked_in: seen.size } } }; }
    return { json: { ok: true } };
  };

  await check('REAL CAMERA PATH: a camera showing a ticket QR is decoded, sent to the server, and CHECKED IN is shown in green', async () => {
    seen = new Set(); const page = await open(cfg('checkin_staff'), defaultApi); await page.waitForSelector('#ciProg');
    await page.click('#ciStart'); await page.waitForFunction(() => /CHECKED IN/.test(document.querySelector('#ciResult')?.textContent || ''), null, { timeout: 15000 });
    const scan = page.state.calls.find((c) => c.body.action === 'scan'); assert.equal(scan.body.code, TICKET_URL, 'the decoded QR text is exactly the ticket link');
    assert.deepEqual(scan.body.scope, { type: 'event', id: EV_A }); assert.match(scan.auth, /^Bearer tok-checkin_staff-/);
    assert.equal(await page.$eval('#ciResult', (e) => e.className), 'scanres ok'); assert.match(await page.textContent('#ciResult'), /Ada Obi[\s\S]*LRCT-001[\s\S]*Paid/);
    assert.match(await page.textContent('#ciCounts'), /Checked in: 1 of 120/); assert.ok(page.state.jsqrLoaded >= 1, 'the QR library was loaded because this browser has no built-in detector');
    await page.screenshot({ path: SHOTS + '/ci-ok.png' }); assert.deepEqual(page.errors, []);
  });

  await check('a QR left in view is NOT submitted again every moment (3-second cooldown); a later re-scan is "already checked in" (amber)', async () => {
    seen = new Set(); const page = await open(cfg('checkin_staff'), defaultApi); await page.click('#ciStart');
    await page.waitForFunction(() => /CHECKED IN/.test(document.querySelector('#ciResult').textContent), null, { timeout: 15000 }); const t0 = Date.now();
    await sleep(2200); const n1 = page.state.calls.filter((c) => c.body.action === 'scan').length; assert.equal(n1, 1, 'still just one request after 2.2 seconds with the QR in view');
    await page.waitForFunction(() => /ALREADY CHECKED IN/.test(document.querySelector('#ciResult').textContent), null, { timeout: 8000 });
    assert.equal(await page.$eval('#ciResult', (e) => e.className), 'scanres dup'); assert.match(await page.textContent('#ciResult'), /First checked in at[\s\S]*by door1@x\.test/);
    await page.screenshot({ path: SHOTS + '/ci-dup.png' }); assert.ok(Date.now() - t0 >= 2800);
  });

  await check('the phone path: a browser WITH the built-in QR detector uses it (no library download)', async () => {
    seen = new Set(); const page = await open(cfg('checkin_staff', { fakeDetector: TICKET_URL }), defaultApi); await page.click('#ciStart');
    await page.waitForFunction(() => /CHECKED IN/.test(document.querySelector('#ciResult').textContent), null, { timeout: 15000 });
    assert.equal(page.state.jsqrLoaded, 0); assert.equal(await page.evaluate(() => window.__detectorSawVideo), true, 'the detector was handed the live video element');
    assert.equal(page.state.calls.find((c) => c.body.action === 'scan').body.code, TICKET_URL);
  });

  await check('Stop camera and leaving the page both switch the camera OFF', async () => {
    const page = await open(cfg('super_admin'), defaultApi); await page.click('[data-view=checkin]'); await page.waitForSelector('#ciStart'); await page.click('#ciStart'); await page.waitForSelector('#ciStop:not(.hidden)');
    assert.equal(await page.evaluate(() => window.__streams.every((s) => s.getTracks().every((t) => t.readyState === 'live'))), true);
    await page.click('#ciStop'); assert.equal(await page.evaluate(() => window.__streams.every((s) => s.getTracks().every((t) => t.readyState === 'ended'))), true, 'stopped by the button'); assert.match(await page.textContent('#ciCamMsg'), /Camera is off/);
    await page.click('#ciStart'); await page.waitForSelector('#ciStop:not(.hidden)'); await page.click('[data-view=account]'); await page.waitForSelector('#pwForm');
    assert.equal(await page.evaluate(() => window.__streams.length >= 2 && window.__streams.every((s) => s.getTracks().every((t) => t.readyState === 'ended'))), true, 'stopped by leaving the screen');
    const before = page.state.calls.length; await sleep(1200); assert.equal(page.state.calls.filter((c) => c.body.action === 'scan').length, 0, 'no scanning after leaving'); assert.ok(page.state.calls.length >= before);
  });

  await check('camera permission denied: a clear message, and the search below still works', async () => {
    const page = await open(cfg('checkin_staff', { cameraError: 'NotAllowedError' }), async (b) => b.action === 'lookup' ? { json: { ok: true, result: 'ok', matches: [{ registration_id: 'r1', full_name: 'Bola Free', registration_number: 'LRCT-002', email_hint: 'b***@x.test', status: 'free', checked_in_at: null }] } } : defaultApi(b));
    await page.click('#ciStart'); assert.match(await page.textContent('#ciCamMsg'), /Camera blocked.*Allow the camera/); assert.equal(await page.isVisible('#ciStart'), true, 'the button stays so they can retry');
    await page.fill('#ciQuery', 'bola'); await page.click('#ciFind button'); await page.waitForSelector('[data-ci]'); assert.match(await page.textContent('#ciMatches'), /Bola Free/);
    const nf = await open(cfg('checkin_staff', { cameraError: 'NotFoundError' }), defaultApi); await nf.click('#ciStart'); assert.match(await nf.textContent('#ciCamMsg'), /No camera found/);
  });

  const typed = async (result, extra) => { const page = await open(cfg('checkin_staff'), async (b) => b.action === 'scan' ? { json: Object.assign({ ok: true, result, full_name: 'Test Person', registration_number: 'LRCT-009', programme: 'Webinar B' }, extra || {}) } : defaultApi(b)); await page.fill('#ciQuery', CODE); await page.click('#ciFind button'); await page.waitForFunction(() => !/Ready to scan/.test(document.querySelector('#ciResult').textContent)); return page; };
  await check('every result the door can meet has its own colour, wording and no confusing detail', async () => {
    const t = async (result, cls, re, extra) => { const p = await typed(result, extra); assert.equal(await p.$eval('#ciResult', (e) => e.className), 'scanres ' + cls, result); assert.match(await p.textContent('#ciResult'), re, result); await p.ctx.close(); };
    await t('checked_in', 'ok', /CHECKED IN/, { status: 'complimentary' }); await t('not_found', 'bad', /TICKET NOT FOUND/); await t('not_confirmed', 'bad', /NOT CONFIRMED[\s\S]*Payment was not completed/);
    await t('wrong_programme', 'bad', /WRONG PROGRAMME[\s\S]*This ticket is for: Webinar B/); await t('forbidden', 'bad', /NOT ALLOWED[\s\S]*not assigned/); await t('not_a_ticket', 'bad', /NOT A LEADERSHIP ROOM TICKET/); await t('whatever', 'bad', /SOMETHING WENT WRONG/);
  });

  await check('a lost connection says the person was NOT checked in (it never pretends success)', async () => {
    const page = await open(cfg('checkin_staff'), defaultApi); await page.ctx.unroute('**/api/checkin'); await page.ctx.route('**/api/checkin', (r) => { const b = JSON.parse(r.request().postData() || '{}'); if (b.action === 'scan') return r.abort('connectionfailed'); r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b.action === 'programmes' ? { ok: true, programmes: PROGS } : { ok: true, result: 'ok', confirmed: 1, checked_in: 0, recent: [] }) }); });
    await page.fill('#ciQuery', CODE); await page.click('#ciFind button'); await page.waitForFunction(() => /NO CONNECTION/.test(document.querySelector('#ciResult').textContent));
    assert.match(await page.textContent('#ciResult'), /NOT checked in/); assert.equal(await page.$eval('#ciResult', (e) => e.className), 'scanres bad'); assert.ok(!/CHECKED IN$/m.test(await page.textContent('#ciResult')));
  });

  await check('the chosen programme is what is sent, and it is remembered', async () => {
    seen = new Set(); const page = await open(cfg('checkin_staff'), defaultApi); await page.selectOption('#ciProg', 'event:' + EV_B); await page.fill('#ciQuery', CODE); await page.click('#ciFind button'); await page.waitForFunction(() => /CHECKED IN/.test(document.querySelector('#ciResult').textContent));
    assert.deepEqual(page.state.calls.find((c) => c.body.action === 'scan').body.scope, { type: 'event', id: EV_B }); assert.equal(await page.evaluate(() => localStorage.getItem('lr_checkin_scope')), 'event:' + EV_B);
    await page.reload(); await page.waitForSelector('#ciProg'); assert.equal(await page.inputValue('#ciProg'), 'event:' + EV_B, 'remembered after a reload');
  });

  await check('manual look-up: search, check in, already-checked-in shown, hostile names are not run as code', async () => {
    let looked = 0; const page = await open(cfg('checkin_staff'), async (b) => { if (b.action === 'lookup') { looked++; return { json: { ok: true, result: 'ok', matches: [{ registration_id: 'r1', full_name: '<img src=x onerror="window.__xss=1">Ada', registration_number: 'LRCT-001', email_hint: 'a***@x.test', status: 'paid', checked_in_at: null }, { registration_id: 'r2', full_name: 'Bola', registration_number: 'LRCT-002', email_hint: 'b***@x.test', status: 'free', checked_in_at: new Date().toISOString() }] } }; } if (b.action === 'checkin') return { json: { ok: true, result: 'checked_in', full_name: 'Ada', registration_number: 'LRCT-001', status: 'paid', counts: { confirmed: 9, checked_in: 1 } } }; return defaultApi(b); });
    await page.fill('#ciQuery', 'a'); await page.click('#ciFind button'); assert.match(await page.textContent('#ciMatches'), /at least 2 letters/); assert.equal(looked, 0);
    await page.fill('#ciQuery', 'ad'); await page.click('#ciFind button'); await page.waitForSelector('[data-ci]'); assert.equal(await page.evaluate(() => window.__xss), undefined); assert.equal(await page.$$eval('#ciMatches img', (x) => x.length), 0);
    assert.equal(await page.$$eval('[data-ci]', (x) => x.length), 1, 'only the person not yet checked in has a button'); assert.match(await page.textContent('#ciMatches'), /Checked in \d/);
    await page.click('[data-ci="r1"]'); await page.waitForFunction(() => /CHECKED IN/.test(document.querySelector('#ciResult').textContent)); assert.deepEqual(page.state.calls.find((c) => c.body.action === 'checkin').body.registration_id, 'r1'); assert.equal(await page.inputValue('#ciQuery'), '');
    const none = await open(cfg('checkin_staff'), async (b) => b.action === 'lookup' ? { json: { ok: true, result: 'ok', matches: [] } } : defaultApi(b)); await none.fill('#ciQuery', 'zzz'); await none.click('#ciFind button'); await none.waitForFunction(() => /Nobody matched/.test(document.querySelector('#ciMatches').textContent));
  });

  await check('staff with no assigned programme see a plain explanation; staff land on Check-in and cannot open Attendance', async () => {
    const none = await open(cfg('checkin_staff'), async (b) => b.action === 'programmes' ? { json: { ok: true, programmes: [] } } : defaultApi(b)); assert.match(await none.textContent('#view'), /not assigned to any programme/);
    const staff = await open(cfg('checkin_staff'), defaultApi); assert.ok(await staff.isVisible('#ciProg'), 'lands on the scanner'); const nav = await staff.$$eval('.navbtn:not(.hidden)', (b) => b.map((x) => x.textContent.trim())); assert.deepEqual(nav, ['Overview', 'Check-in', 'My account']);
    await staff.evaluate(() => document.querySelector('[data-view=attendance]').click()); await staff.waitForTimeout(200); assert.match(await staff.textContent('#view'), /does not include this section/);
    const mgr = await open(cfg('event_manager'), defaultApi); assert.ok((await mgr.$$eval('.navbtn:not(.hidden)', (b) => b.map((x) => x.textContent.trim()))).includes('Attendance'));
  });

  const regs = [{ id: 'r1', full_name: 'Ada Obi', email: 'ada@x.test', registration_number: 'LRCT-001', payment_status: 'paid', event_id: EV_A }, { id: 'r2', full_name: '=HYPERLINK("http://evil","x")', email: 'bola@x.test', registration_number: 'LRCT-002', payment_status: 'free', event_id: EV_A }, { id: 'r3', full_name: 'Chidi Eze', email: 'chidi@x.test', registration_number: 'LRCT-003', payment_status: 'complimentary', event_id: EV_A }, { id: 'r9', full_name: 'Other Event', email: 'o@x.test', registration_number: 'LRCT-009', payment_status: 'paid', event_id: EV_B }, { id: 'r8', full_name: 'Unpaid Person', email: 'u@x.test', registration_number: null, payment_status: 'pending', event_id: EV_A }];
  const cks = [{ registration_id: 'r1', event_id: EV_A, checked_in_at: '2026-12-09T10:05:00Z', checked_in_by_email: 'door1@x.test', method: 'qr' }];
  await check('Attendance: counts, filters, search, manual check-in, undo (with confirmation), and a spreadsheet-safe CSV', async () => {
    let acts = []; const page = await open(cfg('event_manager', { tables: Object.assign(cfg('x').tables, { admin_users: [{ user_id: 'u-1', role: 'event_manager', scope_all: true, email: 'm@x.test' }], registrations: regs, checkins: cks }) }), async (b) => { if (b.action === 'checkin' || b.action === 'undo') { acts.push(b); return { json: { ok: true, result: b.action === 'undo' ? 'undone' : 'checked_in' } }; } return defaultApi(b); });
    await page.click('[data-view=attendance]'); await page.waitForSelector('#atRows tr');
    assert.deepEqual(await page.$$eval('.cards .stat b', (x) => x.map((e) => e.textContent)), ['3', '1', '2', '33%'], 'only the 3 confirmed people of THIS programme are counted (not the unpaid one, not the other event)');
    await page.selectOption('#atFilter', 'in'); assert.equal(await page.$$eval('#atRows tr', (x) => x.length), 1); await page.selectOption('#atFilter', 'out'); assert.equal(await page.$$eval('#atRows tr', (x) => x.length), 2); await page.selectOption('#atFilter', '');
    await page.fill('#atSearch', 'chidi'); assert.equal(await page.$$eval('#atRows tr', (x) => x.length), 1); await page.fill('#atSearch', '');
    await page.click('[data-in="r3"]'); await page.waitForFunction(() => /checked in\./.test(document.querySelector('#atMsg').textContent)); assert.deepEqual(acts[0], { action: 'checkin', scope: { type: 'event', id: EV_A }, registration_id: 'r3' });
    await page.click('[data-undo="r1"]'); await page.waitForFunction(() => /undone/.test(document.querySelector('#atMsg').textContent)); assert.deepEqual(acts[1], { action: 'undo', registration_id: 'r1' });
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#atExport')]); const csv = fs.readFileSync(await dl.path(), 'utf8');
    assert.match(csv.split('\r\n')[0], /registration_number,full_name,email,status,checked_in,checked_in_at,checked_in_by,method/); assert.ok(csv.includes('"LRCT-001","Ada Obi","ada@x.test","paid","yes","2026-12-09T10:05:00Z","door1@x.test","qr"'), 'the checked-in person\'s exact CSV row');
    assert.ok(csv.includes('"LRCT-003","Chidi Eze","chidi@x.test","complimentary","no","","",""'), 'a person who has not arrived has "no" and empty times'); assert.ok(csv.includes('"\'=HYPERLINK('), 'a name that looks like a formula is neutralised'); assert.ok(!csv.includes('Other Event') && !csv.includes('Unpaid'));
    await page.screenshot({ path: SHOTS + '/attendance.png', fullPage: true });
  });

  await check('the scanner page fits a phone with no sideways scrolling', async () => {
    const page = await open(cfg('checkin_staff'), defaultApi); assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)); await page.screenshot({ path: SHOTS + '/ci-idle.png', fullPage: true });
  });

  await browser.close(); server.close();
  console.log(failures ? '\n' + failures + ' CHECK-IN UI TEST(S) FAILED' : '\nALL CHECK-IN UI TESTS PASSED'); process.exit(failures ? 1 : 0);
})();
