'use strict';
/*
 * Real-browser test of the REAL admin/index.html + admin/admin.js (Supabase is stubbed; no network).
 * Proves what each role SEES and how the dashboard behaves. Database enforcement is proven in tests/db/.
 *   NODE_PATH=/opt/npm-tools/node_modules node tests/admin-ui.js
 */
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert/strict');
const { chromium } = require('playwright');
const ROOT = path.join(__dirname, '..'); const SHOTS = process.env.SHOTS || '/tmp/shots'; fs.mkdirSync(SHOTS, { recursive: true });
const EV_A = '11111111-1111-4111-8111-111111111111', EV_B = '44444444-4444-4444-8444-444444444444', ED_1 = '22222222-2222-4222-8222-222222222222';

const STUB = `
(function(){
  var CFG = window.__CFG, T = CFG.tables, calls = window.__calls = [];
  function canEdit(table,id){ if(CFG.role==='super_admin') return true; if(CFG.role!=='event_manager') return false; if(CFG.denyUpdates) return false;
    if(CFG.scope_all) return true; return CFG.scopes.some(function(s){return (table==='events'&&s.event_id===id)||(table==='editions'&&s.edition_id===id);}); }
  function B(table){ var f=[], op='select', payload=null, head=false, one=false, wantRows=false;
    var b={ select:function(c,o){ if(op!=='select'){wantRows=true;return b;} if(o&&o.head)head=true; if(o&&o.count)b._count=true; return b; },
      eq:function(k,v){f.push([k,v]);return b;}, order:function(){return b;}, limit:function(){return b;}, range:function(){return b;}, maybeSingle:function(){one=true;return b;},
      insert:function(o){op='insert';payload=o;return b;}, update:function(o){op='update';payload=o;return b;}, delete:function(){op='delete';return b;},
      then:function(res,rej){ return Promise.resolve(run()).then(res,rej); } };
    function match(r){return f.every(function(p){return String(r[p[0]])===String(p[1]);});}
    function run(){ calls.push({table:table,op:op,payload:payload});
      var rows=(T[table]||[]); if(table==='admin_scopes'){ rows=CFG.scopes.map(function(s){return Object.assign({user_id:CFG.userId},s);}); }
      if(table==='admin_users'&&op==='select'){ rows=rows.filter(function(r){return r.user_id===CFG.userId;}); }
      if(op==='select'){ var out=rows.filter(match); if(head) return {count:out.length,data:null,error:null}; return one?{data:out[0]||null,error:null}:{data:out,error:null,count:out.length}; }
      if((op==='insert'||op==='update')&&CFG.schema&&CFG.schema[table]){ var bad=Object.keys(payload).filter(function(k){return CFG.schema[table].indexOf(k)<0;}); if(bad.length) return {data:null,error:{message:"Could not find the '"+bad[0]+"' column of '"+table+"' in the schema cache"}}; }
      if(op==='insert'){ if(CFG.role!=='super_admin'&&table!=='announcements') return {data:null,error:{message:'new row violates row-level security policy'}}; return {data:null,error:null}; }
      if(op==='update'){ var hit=rows.filter(match).filter(function(r){return canEdit(table,r.id);}); hit.forEach(function(r){Object.assign(r,payload);}); return {data:wantRows?hit:null,error:null}; }
      if(op==='delete'){ return {data:null,error:CFG.deleteError?{message:CFG.deleteError}:null}; } }
    return b; }
  window.supabase={createClient:function(){ return {
    from:B, rpc:function(n){ return Promise.resolve({data:n==='is_admin'?true:null,error:null}); },
    auth:{ signInWithPassword:function(){ return Promise.resolve({data:{user:{id:CFG.userId,email:CFG.email}},error:null}); },
      getSession:function(){ return Promise.resolve({data:{session:CFG.signedIn?{access_token:'tok-'+CFG.role+'-aaaaaaaaaaaaaaaaaaaa',user:{id:CFG.userId,email:CFG.email}}:null}}); },
      signOut:function(){return Promise.resolve({});}, onAuthStateChange:function(){}, updateUser:function(o){ window.__pw=o.password; return Promise.resolve({error:CFG.pwError?{message:CFG.pwError}:null}); } },
    storage:{ from:function(){ return { list:function(){return Promise.resolve({data:[],error:null});}, getPublicUrl:function(){return {data:{publicUrl:''}};} }; } } }; }};
})();`;

function cfg(over) {
  const events = [{ id: EV_A, title: 'Campus Tour A', event_date: null, status: 'published', created_at: '2026-01-02' }, { id: EV_B, title: 'Webinar B', event_date: null, status: 'published', created_at: '2026-01-01' }];
  return Object.assign({ signedIn: true, role: 'super_admin', userId: 'u-1', email: 'gift@example.test', scope_all: false, scopes: [],
    tables: { events, editions: [{ id: ED_1, title: 'Edition One', status: 'published', created_at: '2026-01-01' }], registrations: [], announcements: [],
      admin_users: [{ user_id: 'u-1', role: 'super_admin', scope_all: false, email: 'gift@example.test', full_name: 'Gift' }], admin_scopes: [], site_settings: [] } }, over || {});
}
const SCHEMA = JSON.parse(fs.readFileSync(path.join(__dirname, 'schema-columns.json'), 'utf8'));
let failures = 0; const log = (ok, name, extra) => { console.log((ok ? 'ok   ' : 'FAIL ') + name + (extra ? ' — ' + extra : '')); if (!ok) failures++; };
async function check(name, fn) { try { await fn(); log(true, name); } catch (e) { log(false, name, e.message.split('\n')[0]); } }

(async () => {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.jpg': 'image/jpeg' };
  const server = http.createServer((req, res) => { let p = decodeURIComponent(req.url.split('?')[0]); if (p.endsWith('/')) p += 'index.html'; const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.statusCode = 404; return res.end(); } res.setHeader('Content-Type', mime[path.extname(f)] || 'text/plain'); res.end(fs.readFileSync(f)); }).listen(4175);
  const browser = await chromium.launch(); const apiCalls = [];

  let compHandler = null;
  async function open(config, apiHandler) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
    await ctx.route('https://cdn.jsdelivr.net/**', (r) => r.fulfill({ contentType: 'text/javascript', body: 'window.__cdn=1;' }));
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await ctx.route('**/api/admin-users', async (r) => { const body = JSON.parse(r.request().postData() || '{}'); apiCalls.push({ body, auth: r.request().headers()['authorization'] });
      const out = apiHandler ? await apiHandler(body) : { status: 200, json: { ok: true } }; r.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.json) }); });
    await ctx.route('**/api/admin-registration', async (r) => { const body = JSON.parse(r.request().postData() || '{}'); apiCalls.push({ endpoint: 'admin-registration', body, auth: r.request().headers()['authorization'] });
      const out = compHandler ? await compHandler(body) : { status: 200, json: { ok: true, registration_number: 'LRCT-099' } }; r.fulfill({ status: out.status, contentType: 'application/json', body: JSON.stringify(out.json) }); });
    const page = await ctx.newPage(); const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    config.schema = SCHEMA; await page.addInitScript('window.__CFG=' + JSON.stringify(config) + ';' + STUB);
    await page.goto('http://localhost:4175/admin/'); await page.waitForSelector('#app:not(.hidden)', { timeout: 5000 }); await page.waitForTimeout(150);
    page.errors = errors; return page;
  }
  const visibleNav = (page) => page.$$eval('.navbtn', (bs) => bs.filter((b) => !b.classList.contains('hidden')).map((b) => b.textContent.trim()));

  await check('super admin: sees every section including Administrators and My account', async () => {
    const page = await open(cfg()); const nav = await visibleNav(page);
    assert.deepEqual(nav, ['Overview', 'Editions', 'Events & Campus Tour', 'Registrations', 'Check-in', 'Attendance', 'Media library', 'Announcements', 'Website settings', 'Administrators', 'My account']);
    assert.match(await page.textContent('#userTag'), /GIFT · SUPER ADMIN/); assert.deepEqual(page.errors, []);
  });

  await check('event manager (assigned to Campus Tour A only): limited nav, no create/delete, view-only on others', async () => {
    const page = await open(cfg({ role: 'event_manager', userId: 'u-2', email: 'm@x.test', scopes: [{ event_id: EV_A }],
      tables: Object.assign({}, cfg().tables, { admin_users: [{ user_id: 'u-2', role: 'event_manager', scope_all: false, email: 'm@x.test', full_name: 'Mgr' }] }) }));
    assert.deepEqual(await visibleNav(page), ['Overview', 'Editions', 'Events & Campus Tour', 'Registrations', 'Check-in', 'Attendance', 'My account']);
    await page.click('[data-view=events]'); await page.waitForSelector('#itemForm');
    assert.equal(await page.$$eval('[data-delete]', (x) => x.length), 0, 'no delete buttons');
    assert.equal(await page.$$eval('[data-edit]', (x) => x.length), 1, 'only the assigned event is editable');
    assert.match(await page.textContent('#view'), /View only/); assert.match(await page.textContent('#view'), /Only a Super Admin can create or delete/);
    await page.fill('input[name=title]', 'Brand new'); await page.click('#itemForm button[type=submit]');
    assert.match(await page.textContent('#formMsg'), /Only a Super Admin can create new items/);
    assert.ok(!(await page.evaluate(() => window.__calls.some((c) => c.op === 'insert'))), 'no insert was even attempted');
    await page.click('[data-edit]'); await page.fill('input[name=title]', 'Campus Tour A (renamed)'); await page.click('#itemForm button[type=submit]');
    await page.waitForFunction(() => /Saved successfully/.test(document.querySelector('#formMsg')?.textContent || ''), null, { timeout: 3000 });
    assert.deepEqual(page.errors, []);
  });

  await check('hidden sections stay unavailable even if forced open', async () => {
    const page = await open(cfg({ role: 'event_manager', userId: 'u-2', email: 'm@x.test', scopes: [{ event_id: EV_A }], tables: Object.assign({}, cfg().tables, { admin_users: [{ user_id: 'u-2', role: 'event_manager', scope_all: false, email: 'm@x.test' }] }) }));
    for (const v of ['admins', 'settings', 'media']) { await page.evaluate((view) => document.querySelector('[data-view=' + view + ']').click(), v); await page.waitForTimeout(100); assert.match(await page.textContent('#view'), /Your role does not include this section/, v); }
    assert.ok(!(await page.evaluate(() => window.__calls.some((c) => c.table === 'site_settings'))), 'settings were never even queried');
  });

  await check('a refused save is reported honestly (not "Saved successfully")', async () => {
    const page = await open(cfg({ role: 'event_manager', userId: 'u-2', email: 'm@x.test', scope_all: true, denyUpdates: true, tables: Object.assign({}, cfg().tables, { admin_users: [{ user_id: 'u-2', role: 'event_manager', scope_all: true, email: 'm@x.test' }] }) }));
    await page.click('[data-view=events]'); await page.waitForSelector('[data-edit]'); await page.click('[data-edit]'); await page.fill('input[name=title]', 'x'); await page.click('#itemForm button[type=submit]');
    await page.waitForFunction(() => /permission/.test(document.querySelector('#formMsg')?.textContent || ''), null, { timeout: 3000 });
    assert.ok(!/Saved successfully/.test(await page.textContent('#formMsg')));
  });

  await check('event manager with "all" also gets Announcements', async () => {
    const page = await open(cfg({ role: 'event_manager', userId: 'u-2', email: 'm@x.test', scope_all: true, tables: Object.assign({}, cfg().tables, { admin_users: [{ user_id: 'u-2', role: 'event_manager', scope_all: true, email: 'm@x.test' }] }) }));
    assert.ok((await visibleNav(page)).includes('Announcements')); assert.ok(!(await visibleNav(page)).includes('Administrators'));
  });

  await check('check-in staff: only Overview, Check-in and My account', async () => {
    const page = await open(cfg({ role: 'checkin_staff', userId: 'u-3', email: 's@x.test', scopes: [{ event_id: EV_A }], tables: Object.assign({}, cfg().tables, { admin_users: [{ user_id: 'u-3', role: 'checkin_staff', scope_all: false, email: 's@x.test' }] }) }));
    assert.deepEqual(await visibleNav(page), ['Overview', 'Check-in', 'My account']); assert.deepEqual(page.errors, []);
  });

  const listJson = { ok: true, me: 'u-1', events: [{ id: EV_A, title: 'Campus Tour A' }, { id: EV_B, title: 'Webinar B' }], editions: [{ id: ED_1, title: 'Edition One' }],
    admins: [{ user_id: 'u-1', email: 'gift@example.test', full_name: 'Gift', role: 'super_admin', scope_all: false, scopes: [] }, { user_id: 'u-2', email: 'm@x.test', full_name: 'Mgr', role: 'event_manager', scope_all: false, scopes: [{ type: 'event', id: EV_A }] }] };
  let added = false;
  const api = async (b) => { if (b.action === 'list') return { status: 200, json: added ? Object.assign({}, listJson, { admins: listJson.admins.concat([{ user_id: 'u-9', email: 'new@x.test', full_name: 'New', role: 'checkin_staff', scope_all: false, scopes: [{ type: 'event', id: EV_B }] }]) }) : listJson };
    if (b.action === 'add') { added = true; return { status: 200, json: { ok: true, user_id: 'u-9', temp_password: 'AbCdEfGh23456789', existing_account: false } }; }
    if (b.action === 'reset_password') return { status: 200, json: { ok: true, temp_password: 'ResetPw23456789x' } };
    if (b.action === 'remove') return { status: 200, json: { ok: true } }; return { status: 200, json: { ok: true } }; };

  await check('Administrators: lists team, adds someone with scopes, shows the temporary password once, sends a Bearer token', async () => {
    apiCalls.length = 0; const page = await open(cfg(), api); page.on('dialog', (d) => d.accept());
    await page.click('[data-view=admins]'); await page.waitForSelector('#adminForm');
    assert.equal(await page.inputValue('#adminForm select[name=role]'), 'checkin_staff', 'new administrators default to the least-privileged role');
    assert.match(await page.textContent('#view'), /Mgr[\s\S]*Event: Campus Tour A/); assert.match(await page.textContent('#view'), /Everything/);
    await page.screenshot({ path: SHOTS + '/admins-list.png', fullPage: true });
    await page.fill('#adminForm input[name=email]', 'new@x.test'); await page.fill('input[name=full_name]', 'New'); await page.selectOption('select[name=role]', 'checkin_staff');
    assert.equal(await page.isVisible('#scopeList'), true, 'scope choices visible for a non-super role');
    await page.check('[data-scope="event:' + EV_B + '"]'); await page.click('#adminSave');
    await page.waitForSelector('#pwVal'); assert.equal(await page.textContent('#pwVal'), 'AbCdEfGh23456789');
    const add = apiCalls.find((c) => c.body.action === 'add'); assert.equal(add.body.role, 'checkin_staff'); assert.deepEqual(add.body.scopes, [{ type: 'event', id: EV_B }]); assert.equal(add.body.scope_all, false);
    assert.match(add.auth, /^Bearer tok-super_admin-/); assert.match(await page.textContent('#view'), /new@x\.test/);
    await page.screenshot({ path: SHOTS + '/admins-added.png', fullPage: true });
    await page.click('#pwCopy'); assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'AbCdEfGh23456789'); assert.deepEqual(page.errors, []);
  });

  await check('Administrators: choosing Super Admin hides scopes; "all" hides the item list; you cannot edit your own role; no self-remove button', async () => {
    const page = await open(cfg(), api); await page.click('[data-view=admins]'); await page.waitForSelector('#adminForm');
    await page.selectOption('select[name=role]', 'super_admin'); assert.equal(await page.isVisible('#scopeBox'), false);
    await page.selectOption('select[name=role]', 'event_manager'); assert.equal(await page.isVisible('#scopeBox'), true);
    await page.check('input[name=scope_all]'); assert.equal(await page.isVisible('#scopeList'), false);
    const mine = (await page.$$('tbody tr'))[0]; assert.equal((await mine.$$('[data-aremove]')).length, 0); assert.equal((await mine.$$('[data-areset]')).length, 0);
    await page.click('[data-aedit="u-1"]'); assert.equal(await page.isDisabled('select[name=role]'), true);
  });

  await check('Administrators: editing loads current role and scopes; reset and remove call the API', async () => {
    apiCalls.length = 0; const page = await open(cfg(), api); page.on('dialog', (d) => d.accept());
    await page.click('[data-view=admins]'); await page.waitForSelector('#adminForm'); await page.click('[data-aedit="u-2"]');
    assert.equal(await page.inputValue('select[name=role]'), 'event_manager'); assert.equal(await page.isChecked('[data-scope="event:' + EV_A + '"]'), true); assert.equal(await page.isChecked('[data-scope="event:' + EV_B + '"]'), false);
    assert.equal(await page.$eval('#adminForm input[name=email]', (e) => e.readOnly), true);
    await page.click('[data-areset="u-2"]'); await page.waitForSelector('#pwVal'); assert.equal(await page.textContent('#pwVal'), 'ResetPw23456789x');
    await page.click('[data-aremove="u-2"]'); await page.waitForTimeout(200); assert.ok(apiCalls.some((c) => c.body.action === 'remove' && c.body.user_id === 'u-2'));
  });

  await check('Administrators: server errors are shown to the user', async () => {
    const page = await open(cfg(), async (b) => b.action === 'list' ? { status: 200, json: listJson } : { status: 409, json: { ok: false, error: 'already_admin', message: 'That person is already an administrator. Use Edit instead.' } });
    await page.click('[data-view=admins]'); await page.waitForSelector('#adminForm'); await page.fill('#adminForm input[name=email]', 'm@x.test'); await page.check('input[name=scope_all]'); await page.click('#adminSave');
    await page.waitForFunction(() => /already an administrator/.test(document.querySelector('#adminMsg').textContent), null, { timeout: 3000 });
  });

  await check('My account: password rules and update', async () => {
    const page = await open(cfg()); await page.click('[data-view=account]'); await page.waitForSelector('#pwForm');
    await page.fill('input[name=pw]', 'longenough-1'); await page.fill('input[name=pw2]', 'different-123'); await page.click('#pwForm button'); assert.match(await page.textContent('#pwMsg'), /do not match/);
    await page.fill('input[name=pw2]', 'longenough-1'); await page.click('#pwForm button'); await page.waitForFunction(() => /Password updated/.test(document.querySelector('#pwMsg').textContent));
    assert.equal(await page.evaluate(() => window.__pw), 'longenough-1');
  });

  await check('mobile width: Administrators page has no sideways page scroll', async () => {
    const page = await open(cfg(), api); await page.setViewportSize({ width: 390, height: 800 }); await page.click('[data-view=admins]'); await page.waitForSelector('#adminForm');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no horizontal overflow'); await page.screenshot({ path: SHOTS + '/admins-mobile.png', fullPage: true });
  });


  /* ===================== Stage 2 ===================== */
  const evRow = { id: EV_A, title: 'Campus Tour A', slug: 'campus-a', event_date: null, status: 'published', created_at: '2026-01-02', registration_type: 'built_in', registration_open: true, registration_prefix: 'LRCT',
    pricing_mode: 'minimum', min_amount_ngn: 1500, capacity: 200, registration_deadline: '2027-03-01T10:30:00.000Z', form_config: { builtin: { phone: { show: true, required: false }, institution: { show: false } }, fields: [{ key: 'year', label: 'Year of study', type: 'select', required: true, options: ['100L', '200L'] }] } };
  const superCfg = (extra) => cfg(Object.assign({ tables: Object.assign({}, cfg().tables, { events: [evRow, Object.assign({}, evRow, { id: EV_B, title: 'Webinar B', form_config: {} })] }) }, extra || {}));
  const lastWrite = (page) => page.evaluate(() => window.__calls.filter((c) => c.op === 'update' || c.op === 'insert').pop());

  await check('item form: shows pricing mode, amount, capacity, closing date and the form builder; editing loads existing settings', async () => {
    const page = await open(superCfg()); await page.click('[data-view=events]'); await page.waitForSelector('#builder');
    for (const n of ['pricing_mode', 'min_amount_ngn', 'capacity', 'registration_deadline']) assert.ok(await page.$('#itemForm [name=' + n + ']'), n);
    assert.match(await page.textContent('#itemForm select[name=pricing_mode]'), /Free/);
    await page.click('[data-edit="' + EV_A + '"]');
    assert.equal(await page.inputValue('select[name=pricing_mode]'), 'minimum'); assert.equal(await page.inputValue('input[name=capacity]'), '200');
    assert.match(await page.inputValue('input[name=registration_deadline]'), /^2027-03-01T\d\d:30$/, 'deadline shown in local time');
    assert.equal(await page.isChecked('[data-bshow=institution]'), false); assert.equal(await page.isChecked('[data-breq=phone]'), false); assert.equal(await page.isChecked('[data-bshow=phone]'), true);
    assert.equal(await page.$$eval('.qrow', (x) => x.length), 1); assert.equal(await page.inputValue('.qrow [data-q=label]'), 'Year of study'); assert.equal(await page.inputValue('.qrow [data-q=options]'), '100L\n200L');
    await page.screenshot({ path: SHOTS + '/item-form.png', fullPage: true }); assert.deepEqual(page.errors, []);
  });

  await check('saving builds the right settings: ask/required toggles, questions, stable keys, ISO deadline', async () => {
    const page = await open(superCfg()); await page.click('[data-view=events]'); await page.waitForSelector('[data-edit]'); await page.click('[data-edit="' + EV_A + '"]');
    await page.uncheck('[data-bshow=department]'); await page.check('[data-bshow=institution]'); await page.check('[data-breq=institution]');
    await page.click('#addQ'); const rows = await page.$$('.qrow'); const q2 = rows[1];
    await (await q2.$('[data-q=label]')).fill('Year of study'); await (await q2.$('[data-q=type]')).selectOption('checkbox'); await (await q2.$('[data-q=required]')).check();
    await page.selectOption('select[name=pricing_mode]', 'fixed'); await page.fill('input[name=min_amount_ngn]', '5000'); await page.fill('input[name=capacity]', '');
    await page.click('#itemForm button[type=submit]'); await page.waitForFunction(() => /Saved successfully/.test(document.querySelector('#formMsg')?.textContent || ''));
    const w = await lastWrite(page); const p = w.payload;
    assert.equal(p.pricing_mode, 'fixed'); assert.equal(p.min_amount_ngn, '5000'); assert.equal(p.capacity, null, 'blank capacity = no limit'); assert.match(p.registration_deadline, /^2027-03-01T\d\d:30:00\.000Z$/);
    assert.deepEqual(p.form_config.builtin.department, { show: false, required: false }); assert.deepEqual(p.form_config.builtin.institution, { show: true, required: true });
    assert.deepEqual(p.form_config.builtin.phone, { show: true, required: false });
    assert.equal(p.form_config.fields[0].key, 'year', 'an existing question keeps its key so old answers still match');
    assert.equal(p.form_config.fields[1].key, 'year_of_study', 'a new question gets a key made from its text'); assert.equal(p.form_config.fields[1].type, 'checkbox');
    assert.deepEqual(p.form_config.fields[0].options, ['100L', '200L']);
  });

  await check('builder: friendly errors for incomplete questions, a fixed price with no amount, and bad capacity; nothing is saved', async () => {
    const page = await open(superCfg()); await page.click('[data-view=events]'); await page.waitForSelector('[data-edit]'); await page.click('[data-edit="' + EV_A + '"]');
    const before = await page.evaluate(() => window.__calls.length); const msg = () => page.textContent('#formMsg'); const save = () => page.click('#itemForm button[type=submit]');
    await page.click('#addQ'); await save(); assert.match(await msg(), /needs some text/);
    await (await (await page.$$('.qrow'))[1].$('[data-q=label]')).fill('Pick one'); await (await (await page.$$('.qrow'))[1].$('[data-q=type]')).selectOption('select'); await save(); assert.match(await msg(), /at least two different choices/);
    await (await (await page.$$('.qrow'))[1].$('[data-q=options]')).fill('Only one'); await save(); assert.match(await msg(), /at least two different choices/);
    await (await (await page.$$('.qrow'))[1].$('[data-qdel]')).click();
    await page.selectOption('select[name=pricing_mode]', 'fixed'); await page.fill('input[name=min_amount_ngn]', ''); await save(); assert.match(await msg(), /fixed price needs an amount/);
    await page.fill('input[name=min_amount_ngn]', '3000'); await page.fill('input[name=capacity]', '-5'); await save(); assert.match(await msg(), /positive number/);
    assert.equal(await page.evaluate(() => window.__calls.slice(0).filter((c) => c.op === 'update' || c.op === 'insert').length), 0, 'no save was attempted'); assert.ok(before >= 0);
  });

  await check('builder: a required field cannot be hidden; up to 12 questions; reorder and remove work', async () => {
    const page = await open(superCfg()); await page.click('[data-view=events]'); await page.waitForSelector('#builder');
    await page.check('[data-bshow=phone]'); await page.check('[data-breq=phone]'); await page.uncheck('[data-bshow=phone]');
    assert.equal(await page.isChecked('[data-breq=phone]'), false); assert.equal(await page.isDisabled('[data-breq=phone]'), true);
    page.on('dialog', (d) => d.accept()); for (let i = 0; i < 14; i++) await page.click('#addQ'); assert.equal(await page.$$eval('.qrow', (x) => x.length), 12);
    const rows = await page.$$('.qrow'); await (await rows[0].$('[data-q=label]')).fill('First'); await (await rows[1].$('[data-q=label]')).fill('Second');
    await (await rows[1].$('[data-qup]')).click(); assert.equal(await page.inputValue('.qrow:first-child [data-q=label]'), 'Second');
    await (await (await page.$$('.qrow'))[0].$('[data-qdel]')).click(); assert.equal(await page.$$eval('.qrow', (x) => x.length), 11);
  });

  await check('event manager: price, amount and ID prefix are locked and never sent; form, capacity and deadline are still editable', async () => {
    const mgr = cfg({ role: 'event_manager', userId: 'u-2', email: 'm@x.test', scopes: [{ event_id: EV_A }], tables: Object.assign({}, cfg().tables, { events: [evRow], admin_users: [{ user_id: 'u-2', role: 'event_manager', scope_all: false, email: 'm@x.test' }] }) });
    const page = await open(mgr); await page.click('[data-view=events]'); await page.waitForSelector('[data-edit]'); await page.click('[data-edit="' + EV_A + '"]');
    for (const n of ['pricing_mode', 'min_amount_ngn', 'registration_prefix']) assert.equal(await page.isDisabled('#itemForm [name=' + n + ']'), true, n + ' locked');
    for (const n of ['capacity', 'registration_deadline']) assert.equal(await page.isDisabled('#itemForm [name=' + n + ']'), false, n + ' editable');
    await page.fill('input[name=capacity]', '120'); await page.click('#addQ'); await (await (await page.$$('.qrow'))[1].$('[data-q=label]')).fill('Diet'); await page.click('#itemForm button[type=submit]');
    await page.waitForFunction(() => /Saved successfully/.test(document.querySelector('#formMsg')?.textContent || ''));
    const p = (await lastWrite(page)).payload; assert.equal(p.capacity, '120'); assert.equal(p.form_config.fields.length, 2);
    for (const n of ['pricing_mode', 'min_amount_ngn', 'registration_prefix']) assert.ok(!(n in p), n + ' is not even sent');
  });

  const regRows = [
    { id: 'r1', event_id: EV_A, registration_number: 'LRCT-001', full_name: 'Ada Paid', email: 'ada@x.test', payment_status: 'paid', amount_kobo: 150000, amount_paid_kobo: 150000, created_at: '2026-12-01T10:00:00Z', answers: { year: '200L' } },
    { id: 'r2', event_id: EV_A, registration_number: 'LRCT-002', full_name: 'Free Fred', email: 'fred@x.test', payment_status: 'free', amount_kobo: 0, created_at: '2026-12-02T10:00:00Z', answers: { year: '100L', consent: true, gone: 'old answer' } },
    { id: 'r3', event_id: EV_A, registration_number: 'LRCT-003', full_name: 'Dr VIP', email: 'vip@x.test', payment_status: 'complimentary', amount_kobo: 0, payment_note: 'Complimentary: Keynote speaker (issued by gift@example.test)', created_at: '2026-12-03T10:00:00Z', answers: {} },
    { id: 'r4', event_id: EV_A, registration_number: 'LRCT-004', full_name: 'Pending Pat', email: 'pat@x.test', payment_status: 'pending', amount_kobo: 150000, payment_reference: 'LR-ABCDEFGH23456789', created_at: '2026-12-04T10:00:00Z', answers: {} }];
  const regCfg = (over) => superCfg(Object.assign({ tables: Object.assign({}, superCfg().tables, { registrations: regRows }) }, over || {}));

  await check('registrations: new statuses, counts, filter, dash for free amounts, and custom answers with their question labels', async () => {
    const page = await open(regCfg()); await page.click('[data-view=registrations]'); await page.waitForSelector('#regBody tr');
    const text = await page.textContent('#view'); assert.match(text, /Free \(confirmed\)/); assert.match(text, /Complimentary/); assert.match(text, /Free & complimentary/);
    const stats = await page.$$eval('.cards .stat', (els) => els.map((e) => e.querySelector('b').textContent)); assert.deepEqual(stats, ['4', '1', '2', '1'], 'registrations, paid, free+complimentary, pending');
    await page.selectOption('#regStatus', 'free'); assert.equal(await page.$$eval('#regBody tr:not(.hidden) td:first-child b', (x) => x.length), 1);
    await page.selectOption('#regStatus', ''); await page.click('[data-detail="r2"]'); const det = await page.textContent('#det-r2');
    assert.match(det, /Year of study[\s\S]*100L/); assert.match(det, /Yes/, 'checkbox shown as Yes'); assert.match(det, /gone[\s\S]*old answer/, 'an answer whose question was deleted is still shown by its key');
    assert.match(await page.textContent('#regBody'), /Free Fred/); await page.screenshot({ path: SHOTS + '/registrations.png', fullPage: true }); assert.deepEqual(page.errors, []);
  });

  await check('registrations: CSV includes the answers column with question labels', async () => {
    const page = await open(regCfg()); await page.click('[data-view=registrations]'); await page.waitForSelector('#regBody tr');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#exportCsv')]); const csv = fs.readFileSync(await dl.path(), 'utf8');
    assert.match(csv.split('\r\n')[0], /,"?answers"?,/); assert.match(csv, /Year of study: 200L/); assert.match(csv, /Year of study: 100L \| consent: Yes/); assert.match(csv, /complimentary|Complimentary/i);
  });

  await check('complimentary form: Super Admin only; sends a Bearer token; shows the issued ID; reports server errors', async () => {
    apiCalls.length = 0; const page = await open(regCfg()); await page.click('[data-view=registrations]'); await page.waitForSelector('#compToggle'); await page.click('#compToggle');
    await page.selectOption('#compForm select[name=prog]', '1'); await page.fill('#compForm input[name=full_name]', 'Prof Guest'); await page.fill('#compForm input[name=email]', 'prof@x.test'); await page.fill('#compForm input[name=note]', 'Sponsor guest'); await page.check('#compForm input[name=override]');
    await page.click('#compSave'); await page.waitForFunction(() => /LRCT-099/.test(document.querySelector('#regMsg')?.textContent || ''));
    const c = apiCalls.find((x) => x.endpoint === 'admin-registration'); assert.match(c.auth, /^Bearer tok-super_admin-/);
    assert.deepEqual([c.body.action, c.body.item_type, c.body.item_id, c.body.full_name, c.body.email, c.body.note, c.body.override_capacity], ['complimentary', 'event', EV_B, 'Prof Guest', 'prof@x.test', 'Sponsor guest', true]);
    compHandler = async () => ({ status: 409, json: { ok: false, error: 'full', message: 'This programme is full. Tick "Allow even if full" to add this person anyway.' } });
    const page2 = await open(regCfg()); await page2.click('[data-view=registrations]'); await page2.waitForSelector('#compToggle'); await page2.click('#compToggle');
    await page2.fill('#compForm input[name=full_name]', 'X Y'); await page2.fill('#compForm input[name=email]', 'x@y.test'); await page2.fill('#compForm input[name=note]', 'Guest of honour'); await page2.click('#compSave');
    await page2.waitForFunction(() => /is full/.test(document.querySelector('#compMsg').textContent)); compHandler = null;
    const mgrCfg = cfg({ role: 'event_manager', userId: 'u-2', email: 'm@x.test', scope_all: true, tables: Object.assign({}, regCfg().tables, { admin_users: [{ user_id: 'u-2', role: 'event_manager', scope_all: true, email: 'm@x.test' }] }) });
    const page3 = await open(mgrCfg); await page3.click('[data-view=registrations]'); await page3.waitForSelector('#regBody tr'); assert.equal(await page3.$('#compToggle'), null, 'event managers do not see the complimentary form');
  });



  await check('deleting an item that has registrations explains why in plain words and what to do instead (the exact error from the real database)', async () => {
    const fk = 'update or delete on table "events" violates foreign key constraint "registrations_event_id_fkey" on table "registrations"';
    const page = await open(superCfg({ deleteError: fk })); const said = []; page.on('dialog', async (d) => { if (d.type() !== 'confirm') said.push(d.message()); await d.accept(); });
    await page.click('[data-view=events]'); await page.waitForSelector('[data-delete]'); await page.click('[data-delete="' + EV_A + '"]'); await page.waitForTimeout(300);
    assert.equal(said.length, 1); assert.match(said[0], /already has registrations/); assert.match(said[0], /set Status to draft/); assert.ok(!/foreign key|registrations_event_id_fkey/.test(said[0]), 'no technical jargon');
    const p2 = await open(superCfg({ deleteError: 'new row violates row-level security policy' })); const s2 = []; p2.on('dialog', async (d) => { if (d.type() !== 'confirm') s2.push(d.message()); await d.accept(); });
    await p2.click('[data-view=events]'); await p2.waitForSelector('[data-delete]'); await p2.click('[data-delete="' + EV_A + '"]'); await p2.waitForTimeout(300); assert.match(s2[0], /do not have permission/);
  });


  /* ===================== Announcements (against the REAL table columns) ===================== */
  await check('ANNOUNCEMENTS: create, edit, unpublish and list work, sending only columns the real table has', async () => {
    const annRow = { id: 'an1', title: 'Old news', content: 'Old text', status: 'published', created_at: '2026-12-01T10:00:00Z' };
    const page = await open(cfg('super_admin', {}) && Object.assign(cfg(), { role: 'super_admin' })); await page.click('[data-view=announcements]'); await page.waitForSelector('#itemForm');
    await page.fill('#itemForm [name=title]', 'Campus Tour dates announced'); await page.fill('#itemForm [name=content]', 'Join us on 14 March 2027.'); await page.selectOption('#itemForm [name=status]', 'published');
    await page.click('#itemForm button[type=submit]'); await page.waitForFunction(() => /Saved successfully|Could not find/.test(document.querySelector('#formMsg')?.textContent || ''), null, { timeout: 5000 });
    assert.match(await page.textContent('#formMsg'), /Saved successfully/, 'the save must succeed, but the page said: ' + (await page.textContent('#formMsg')));
    const w = await lastWrite(page); assert.equal(w.op, 'insert'); assert.deepEqual(Object.keys(w.payload).sort(), ['content', 'status', 'title'], 'exactly the three announcement fields');
    assert.deepEqual(w.payload, { title: 'Campus Tour dates announced', content: 'Join us on 14 March 2027.', status: 'published' });
  });
  await check('ANNOUNCEMENTS: editing an existing announcement saves too', async () => {
    const t = Object.assign({}, cfg().tables, { announcements: [{ id: 'an1', title: 'Old news', content: 'Old text', status: 'draft', created_at: '2026-12-01T10:00:00Z' }] });
    const page = await open(Object.assign(cfg(), { tables: t })); await page.click('[data-view=announcements]'); await page.waitForSelector('[data-edit="an1"]'); await page.click('[data-edit="an1"]');
    assert.equal(await page.inputValue('#itemForm [name=title]'), 'Old news'); await page.fill('#itemForm [name=title]', 'New title'); await page.selectOption('#itemForm [name=status]', 'published'); await page.click('#itemForm button[type=submit]');
    await page.waitForFunction(() => /Saved successfully|Could not find|permission/.test(document.querySelector('#formMsg')?.textContent || ''), null, { timeout: 5000 }); assert.match(await page.textContent('#formMsg'), /Saved successfully/);
    const w = await lastWrite(page); assert.equal(w.op, 'update'); assert.deepEqual(Object.keys(w.payload).sort(), ['content', 'status', 'title']);
  });
  await check('ANNOUNCEMENTS: an event manager with "all" access can publish; one without cannot even see the page', async () => {
    const mk = (all) => Object.assign(cfg(), { role: 'event_manager', userId: 'u-2', email: 'm@x.test', scope_all: all, tables: Object.assign({}, cfg().tables, { admin_users: [{ user_id: 'u-2', role: 'event_manager', scope_all: all, email: 'm@x.test' }] }) });
    const yes = await open(mk(true)); await yes.click('[data-view=announcements]'); await yes.waitForSelector('#itemForm'); await yes.fill('#itemForm [name=title]', 'From the manager'); await yes.click('#itemForm button[type=submit]');
    await yes.waitForFunction(() => /Saved successfully|Could not find|row-level/.test(document.querySelector('#formMsg')?.textContent || ''), null, { timeout: 5000 }); assert.match(await yes.textContent('#formMsg'), /Saved successfully/);
    const no = await open(mk(false)); assert.ok(!(await visibleNav(no)).includes('Announcements'));
  });
  await check('EVERY dashboard save (editions, events, announcements) only sends columns that exist in the real database', async () => {
    const captured = {}; const page = await open(superCfg()); await page.click('[data-view=announcements]'); await page.waitForSelector('#itemForm'); await page.fill('#itemForm [name=title]', 'Contract announcement'); await page.fill('#itemForm [name=content]', 'Body'); await page.selectOption('#itemForm [name=status]', 'published'); await page.click('#itemForm button[type=submit]'); await page.waitForFunction(() => /Saved successfully/.test(document.querySelector('#formMsg')?.textContent || ''), null, { timeout: 5000 }); captured.announcements = (await lastWrite(page)).payload;
    for (const v of ['editions', 'events']) { await page.click('[data-view=' + v + ']'); await page.waitForSelector('#itemForm'); await page.fill('#itemForm [name=title]', 'Contract ' + v); await page.click('#itemForm button[type=submit]'); await page.waitForFunction(() => /Saved successfully|Could not find|violates/.test(document.querySelector('#formMsg')?.textContent || ''), null, { timeout: 5000 }); assert.match(await page.textContent('#formMsg'), /Saved successfully/, v + ': ' + (await page.textContent('#formMsg'))); captured[v] = (await lastWrite(page)).payload; }
    fs.writeFileSync('/tmp/lr_payloads.json', JSON.stringify(captured, null, 1));
  });

  /* ===================== Stage 3 ===================== */
  const CODE1 = 'a1'.repeat(16), CODE3 = 'c3'.repeat(16);
  const tkRows = [
    Object.assign({}, regRows[0], { ticket_code: CODE1, email_status: 'sent', emailed_at: '2026-12-05T09:00:00Z' }),
    Object.assign({}, regRows[1], { ticket_code: 'b2'.repeat(16), email_status: 'failed', email_error: 'Gmail rejected the sign-in. Check GMAIL_USER and that GMAIL_APP_PASSWORD is a 16-character App Password.' }),
    Object.assign({}, regRows[2], { ticket_code: CODE3, email_status: 'not_configured' }),
    Object.assign({}, regRows[3], { ticket_code: null, email_status: null })];
  const tkCfg = (over) => superCfg(Object.assign({ tables: Object.assign({}, superCfg().tables, { registrations: tkRows }) }, over || {}));
  const mgrTk = () => cfg({ role: 'event_manager', userId: 'u-2', email: 'm@x.test', scope_all: true, tables: Object.assign({}, tkCfg().tables, { admin_users: [{ user_id: 'u-2', role: 'event_manager', scope_all: true, email: 'm@x.test' }] }) });

  await check('registrations: each confirmed row shows its email state; unconfirmed rows show none and have no Resend', async () => {
    const page = await open(tkCfg()); await page.click('[data-view=registrations]'); await page.waitForSelector('#regBody tr');
    const row = (n) => page.locator('#regBody tr', { hasText: n }).first();
    assert.match(await row('LRCT-001').innerText(), /Ticket emailed/); assert.match(await row('LRCT-002').innerText(), /Email failed/); assert.match(await row('LRCT-003').innerText(), /Email not set up/);
    assert.ok(!/Email|emailed/i.test(await row('LRCT-004').innerText()), 'a pending row says nothing about email');
    assert.equal(await page.$$eval('[data-resend]', (x) => x.length), 3, 'Resend only on the 3 confirmed rows'); assert.equal(await page.$('[data-resend="r4"]'), null);
    await page.screenshot({ path: SHOTS + '/registrations-s3.png', fullPage: true });
  });

  await check('details: the ticket link (opens the real ticket page) and the full email problem are shown', async () => {
    const page = await open(tkCfg()); await page.click('[data-view=registrations]'); await page.waitForSelector('#regBody tr'); await page.click('[data-detail="r2"]');
    const d = page.locator('#det-r2'); assert.match(await d.innerText(), /Gmail rejected the sign-in/); const href = await d.locator('a').getAttribute('href'); assert.match(href, /\/ticket\.html\?t=b2b2b2b2/);
    await page.click('[data-detail="r1"]'); assert.match(await page.locator('#det-r1').innerText(), /Ticket emailed/); assert.equal(await page.locator('#det-r1 a').getAttribute('target'), '_blank');
    await page.click('[data-detail="r4"]'); assert.ok(!/Ticket link/.test(await page.locator('#det-r4').innerText()), 'no ticket link before confirmation');
  });

  await check('resend: asks first, sends the right request with a Bearer token, shows the result; errors shown in red', async () => {
    apiCalls.length = 0; compHandler = null; const page = await open(tkCfg()); let asked = ''; page.on('dialog', (d) => { asked = d.message(); d.accept(); });
    await page.click('[data-view=registrations]'); await page.waitForSelector('[data-resend="r1"]'); await page.click('[data-resend="r1"]');
    await page.waitForFunction(() => /LRCT-099|emailed|sent/i.test(document.querySelector('#regMsg')?.textContent || '') || true); await page.waitForTimeout(300);
    assert.match(asked, /ada@x\.test/); const c = apiCalls.find((x) => x.body.action === 'resend_ticket'); assert.equal(c.endpoint, 'admin-registration'); assert.equal(c.body.registration_id, 'r1'); assert.match(c.auth, /^Bearer tok-super_admin-/);
    compHandler = async () => ({ status: 502, json: { ok: false, error: 'email_failed', message: 'The email could not be sent: Gmail rejected the sign-in.' } });
    const p2 = await open(tkCfg()); p2.on('dialog', (d) => d.accept()); await p2.click('[data-view=registrations]'); await p2.waitForSelector('[data-resend="r1"]'); await p2.click('[data-resend="r1"]');
    await p2.waitForFunction(() => /could not be sent/.test(document.querySelector('#regMsg').textContent)); assert.match(await p2.$eval('#regMsg', (e) => e.style.color), /rgb\(165, 29, 37\)|#a51d25/); compHandler = null;
    const p3 = await open(tkCfg()); p3.on('dialog', (d) => d.dismiss()); apiCalls.length = 0; await p3.click('[data-view=registrations]'); await p3.waitForSelector('[data-resend="r1"]'); await p3.click('[data-resend="r1"]'); await p3.waitForTimeout(250);
    assert.ok(!apiCalls.some((x) => x.body.action === 'resend_ticket'), 'cancelling the confirmation sends nothing');
  });

  await check('resend success message is shown to the admin', async () => {
    compHandler = async () => ({ status: 200, json: { ok: true, message: 'Ticket emailed to ada@x.test.' } }); const page = await open(tkCfg()); page.on('dialog', (d) => d.accept());
    await page.click('[data-view=registrations]'); await page.waitForSelector('[data-resend="r1"]'); await page.click('[data-resend="r1"]'); await page.waitForFunction(() => /Ticket emailed to ada@x\.test/.test(document.querySelector('#regMsg').textContent)); compHandler = null;
  });

  await check('event managers can resend (the server checks their programme); only Super Admins get the test-email button', async () => {
    const page = await open(mgrTk()); await page.click('[data-view=registrations]'); await page.waitForSelector('#regBody tr');
    assert.equal(await page.$$eval('[data-resend]', (x) => x.length), 3); assert.equal(await page.$('#testMailBtn'), null); assert.equal(await page.$('#compToggle'), null);
    const sup = await open(tkCfg()); await sup.click('[data-view=registrations]'); await sup.waitForSelector('#testMailBtn');
  });

  await check('test email: asks for an address (defaulting to yours), shows the success or the exact problem', async () => {
    apiCalls.length = 0; compHandler = async (b) => b.action === 'test_email' ? { status: 200, json: { ok: true, message: 'Test email sent to me@x.test from sender@gmail.test. Check the inbox (and spam folder).' } } : { status: 200, json: { ok: true } };
    const page = await open(tkCfg()); let defaultShown = ''; page.on('dialog', (d) => { defaultShown = d.defaultValue(); d.accept('me@x.test'); });
    await page.click('[data-view=registrations]'); await page.waitForSelector('#testMailBtn'); await page.click('#testMailBtn');
    await page.waitForFunction(() => /Test email sent to me@x\.test/.test(document.querySelector('#regMsg').textContent)); assert.equal(defaultShown, 'gift@example.test');
    assert.deepEqual(apiCalls.find((x) => x.body.action === 'test_email').body, { action: 'test_email', to: 'me@x.test' });
    compHandler = async () => ({ status: 200, json: { ok: false, error: 'email_failed', message: 'Gmail rejected the sign-in. Check GMAIL_USER and that GMAIL_APP_PASSWORD is a 16-character App Password.' } });
    const p2 = await open(tkCfg()); p2.on('dialog', (d) => d.accept('me@x.test')); await p2.click('[data-view=registrations]'); await p2.waitForSelector('#testMailBtn'); await p2.click('#testMailBtn');
    await p2.waitForFunction(() => /Gmail rejected the sign-in/.test(document.querySelector('#regMsg').textContent)); compHandler = null;
  });

  await check('complimentary: the result tells the admin whether the ticket was emailed, and why not if it was not', async () => {
    compHandler = async () => ({ status: 200, json: { ok: true, registration_number: 'LRCT-050', emailed: false, email_note: 'Email is not set up yet.' } });
    const page = await open(tkCfg()); await page.click('[data-view=registrations]'); await page.waitForSelector('#compToggle'); await page.click('#compToggle');
    await page.fill('#compForm input[name=full_name]', 'Prof Guest'); await page.fill('#compForm input[name=email]', 'prof@x.test'); await page.fill('#compForm input[name=note]', 'Sponsor guest'); await page.click('#compSave');
    await page.waitForFunction(() => /LRCT-050/.test(document.querySelector('#regMsg')?.textContent || ''));
    const t = await page.textContent('#regMsg'); assert.match(t, /Ticket not emailed/); assert.match(t, /Email is not set up yet/); assert.match(t, /Resend ticket/);
    compHandler = async () => ({ status: 200, json: { ok: true, registration_number: 'LRCT-051', emailed: true } });
    const p2 = await open(tkCfg()); await p2.click('[data-view=registrations]'); await p2.waitForSelector('#compToggle'); await p2.click('#compToggle');
    await p2.fill('#compForm input[name=full_name]', 'Prof Two'); await p2.fill('#compForm input[name=email]', 'prof2@x.test'); await p2.fill('#compForm input[name=note]', 'Speaker'); await p2.click('#compSave');
    await p2.waitForFunction(() => /LRCT-051/.test(document.querySelector('#regMsg')?.textContent || '')); assert.match(await p2.textContent('#regMsg'), /Ticket emailed\./); compHandler = null;
  });

  await browser.close(); server.close();
  console.log(failures ? '\n' + failures + ' UI TEST(S) FAILED' : '\nALL ADMIN UI TESTS PASSED'); process.exit(failures ? 1 : 0);
})();
