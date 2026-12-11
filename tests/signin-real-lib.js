'use strict';
// Runs the REAL admin page with the REAL supabase-js library; only the Supabase network is simulated.
// The library is the self-hosted copy in /vendor, served exactly as the live site serves it (nothing is replaced).
//   NODE_PATH=/opt/npm-tools/node_modules node tests/signin-real-lib.js
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert/strict'); const { chromium } = require('playwright');
const ROOT = path.join(__dirname, '..'); const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const UID = '63ca878f-2ac3-4808-9eec-40c6ed9e1fbf', EMAIL = 'admin@example.test'; const user = { id: UID, aud: 'authenticated', role: 'authenticated', email: EMAIL, app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' };
const jwt = () => [b64({ alg: 'HS256', typ: 'JWT' }), b64({ sub: UID, email: EMAIL, role: 'authenticated', aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 }), 'sig'].join('.');
const srv = http.createServer((q, r) => { let p = decodeURIComponent(q.url.split('?')[0]); if (p.endsWith('/')) p += 'index.html'; const f = path.join(ROOT, p); if (!f.startsWith(ROOT) || !fs.existsSync(f)) { r.statusCode = 404; return r.end(); } r.setHeader('Content-Type', p.endsWith('.html') ? 'text/html' : p.endsWith('.js') ? 'text/javascript' : 'text/plain'); r.end(fs.readFileSync(f)); }).listen(4181);
let failures = 0; const check = async (n, fn) => { try { await fn(); console.log('ok   ' + n); } catch (e) { failures++; console.log('FAIL ' + n + ' — ' + String(e.message).split('\n')[0]); } };
(async () => {
  const br = await chromium.launch();
  async function scenario({ dropFirst = 0, dropAll = false, wrongPassword = false, stall = false, hangRpc = false, hangRole = false, blockLib = false, brokenAdmin = false }) {
    const ctx = await br.newContext({ viewport: { width: 390, height: 800 } }); let tokenCalls = 0; const t0 = Date.now();
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    if (blockLib) await ctx.route('**/vendor/supabase-js-*.js', (r) => r.abort('connectionfailed'));
    if (brokenAdmin) await ctx.route('**/admin/admin.js', (r) => r.fulfill({ contentType: 'text/javascript', body: 'throw new Error("boom while starting");' }));
    await ctx.addInitScript(() => { window.__msgs = []; document.addEventListener('DOMContentLoaded', () => { const m = document.getElementById('loginMessage'); if (m) new MutationObserver(() => window.__msgs.push(m.textContent)).observe(m, { childList: true, characterData: true, subtree: true }); }); });
    await ctx.route('https://ggnlfyzmkzccwfknjszp.supabase.co/**', async (r) => { const u = new URL(r.request().url()), m = r.request().method(); const j = (s, b, h) => r.fulfill({ status: s, contentType: 'application/json', headers: Object.assign({ 'access-control-allow-origin': '*', 'access-control-expose-headers': 'content-range' }, h || {}), body: JSON.stringify(b) });
      if (m === 'OPTIONS') return r.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
      if (u.pathname === '/auth/v1/token') { tokenCalls++; if (dropAll || tokenCalls <= dropFirst) return r.abort('connectionfailed'); if (stall) return; if (wrongPassword) return j(400, { code: 'invalid_credentials', msg: 'Invalid login credentials', message: 'Invalid login credentials' }); return j(200, { access_token: jwt(), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'r', user }); }
      if (u.pathname === '/auth/v1/user') return j(200, user); if (u.pathname === '/rest/v1/rpc/is_admin') { if (hangRpc) return; return j(200, true); }
      if (u.pathname === '/rest/v1/admin_users') { if (hangRole) return; } if (u.pathname === '/rest/v1/admin_users') return j(200, [{ role: 'super_admin', scope_all: false, email: EMAIL, full_name: null }]); if (u.pathname.startsWith('/rest/v1/')) return j(200, [], { 'content-range': '*/0' }); return j(200, {}); });
    const page = await ctx.newPage(); await page.goto('http://localhost:4181/admin/'); await page.waitForTimeout(500);
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.fill('#loginForm input[name=email]', EMAIL); await page.fill('#loginForm input[name=password]', 'pw-123456'); await page.click('#loginForm button[type=submit]');
    return { page, ctx, errors, tokenCalls: () => tokenCalls, t0 };
  }
  const visible = (page) => page.evaluate(() => !document.querySelector('#app').classList.contains('hidden'));
  await check('normal sign-in opens the dashboard on the first try', async () => { const s = await scenario({}); await s.page.waitForFunction(() => !document.querySelector('#app').classList.contains('hidden'), null, { timeout: 8000 }); assert.equal(s.tokenCalls(), 1); await s.ctx.close(); });
  await check('a connection that DROPS the first 2 attempts still signs you in on the 3rd, automatically', async () => { const s = await scenario({ dropFirst: 2 }); await s.page.waitForFunction(() => !document.querySelector('#app').classList.contains('hidden'), null, { timeout: 15000 }); assert.equal(s.tokenCalls(), 3); await s.ctx.close(); });
  await check('while retrying it tells you, in plain words', async () => { const s = await scenario({ dropFirst: 2 }); await s.page.waitForFunction(() => /slow\. Trying again/.test(document.querySelector('#loginMessage').textContent), null, { timeout: 8000 }); await s.ctx.close(); });
  await check('a connection that never works ends with a clear RED message after 3 tries (not a silent reload)', async () => { const s = await scenario({ dropAll: true }); await s.page.waitForFunction(() => /Could not reach the sign-in service/.test(document.querySelector('#loginMessage').textContent), null, { timeout: 15000 }); assert.equal(s.tokenCalls(), 3); assert.equal(await visible(s.page), false); assert.match(await s.page.$eval('#loginMessage', (e) => e.style.color), /rgb\(165, 29, 37\)|#a51d25/); await s.ctx.close(); });
  await check('a WRONG password is not retried and says so', async () => { const s = await scenario({ wrongPassword: true }); await s.page.waitForFunction(() => /Wrong email or password/.test(document.querySelector('#loginMessage').textContent), null, { timeout: 8000 }); assert.equal(s.tokenCalls(), 1, 'one attempt only: no hammering Supabase with a wrong password'); await s.ctx.close(); });
  await check('a request that hangs forever is cut off and retried, and ends with a clear message', async () => { const s = await scenario({ stall: true }); await s.page.waitForFunction(() => /taking too long/.test(document.querySelector('#loginMessage').textContent), null, { timeout: 50000 }); assert.equal(s.tokenCalls(), 3); await s.ctx.close(); });

  await check('YOUR SYMPTOM: sign-in succeeds, then the permission check never answers -> a visible message names the step (no silence)', async () => {
    const s = await scenario({ hangRpc: true }); await s.page.waitForFunction(() => /dashboard stopped at "Checking permissions"/.test(document.querySelector('#loginMessage').textContent), null, { timeout: 25000 });
    assert.equal(await visible(s.page), false); assert.match(await s.page.$eval('#loginMessage', (e) => e.style.color), /rgb\(165, 29, 37\)|#a51d25/); assert.match(await s.page.textContent('#loginMessage'), /reload the page/); await s.ctx.close(); });
  await check('YOUR SYMPTOM, other step: the role lookup never answers -> names "Loading your role"', async () => {
    const s = await scenario({ hangRole: true }); await s.page.waitForFunction(() => /dashboard stopped at "Loading your role"/.test(document.querySelector('#loginMessage').textContent), null, { timeout: 25000 }); await s.ctx.close(); });
  await check('while it works, each step is shown in turn: Signing in, Checking permissions, Loading your role', async () => {
    const s = await scenario({}); await s.page.waitForFunction(() => !document.querySelector('#app').classList.contains('hidden'), null, { timeout: 10000 }); const msgs = (await s.page.evaluate(() => window.__msgs)).join(' | ');
    assert.match(msgs, /Signing in…/); assert.match(msgs, /Checking permissions…/); assert.match(msgs, /Loading your role…/); assert.deepEqual(s.errors, []); await s.ctx.close(); });
  await check('the sign-in library blocked/unreachable -> a clear message about it, and the form never silently reloads the page', async () => {
    const s = await scenario({ blockLib: true }); await s.page.waitForFunction(() => /sign-in library could not load/.test(document.querySelector('#loginMessage').textContent), null, { timeout: 8000 });
    assert.equal(new URL(s.page.url()).search, '', 'no query string: the form did not submit natively'); assert.ok(s.page.url().endsWith('/admin/')); assert.match(await s.page.$eval('#loginMessage', (e) => e.style.color), /rgb\(165, 29, 37\)|#a51d25/); await s.ctx.close(); });
  await check('the dashboard script itself failing to start -> a visible message with the reason, and no silent reload', async () => {
    const s = await scenario({ brokenAdmin: true }); await s.page.waitForFunction(() => /dashboard could not start/.test(document.querySelector('#loginMessage').textContent), null, { timeout: 9000 });
    assert.match(await s.page.textContent('#loginMessage'), /boom while starting/); assert.equal(new URL(s.page.url()).search, ''); await s.ctx.close(); });

  await br.close(); srv.close(); console.log(failures ? '\n' + failures + ' SIGN-IN TEST(S) FAILED' : '\nALL SIGN-IN TESTS PASSED'); process.exit(failures ? 1 : 0);
})();
