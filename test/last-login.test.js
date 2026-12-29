const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { baseWindow, load } = require('./harness');

// Last login: which sign-ins count, that a failure never blocks entry, and
// that the script stamps the right cell of the Members tab and nothing else.

// ── Browser: what counts as a login ────────────────────────────────────────
function authWin() {
  const w = baseWindow({
    PORTAL_CONFIG: { OAUTH_CLIENT_ID: 'id', OAUTH_SCOPE: 'openid email r', OAUTH_SCOPE_WRITE: 'openid email rw', ROOMS_URL: 'https://x/exec' },
    location: { hash: '#/admin', search: '', origin: 'http://x', pathname: '/', assign() {} },
    history: { replaceState() {} },
  });
  vm.createContext(w);
  load(w, 'auth.js', 'login-log.js');
  return w;
}
function comeBack(w, { state } = {}) {
  const s = state || w.sessionStorage.getItem('portal.oauth_state');
  w.location.hash = `#access_token=tok&expires_in=3600&scope=${encodeURIComponent('openid email r rw')}&state=${s}`;
  return w.Auth.consumeRedirectToken();
}

test('a completed sign-in counts once; a reload does not count again', () => {
  const w = authWin();
  w.Auth.signIn('');
  assert.strictEqual(comeBack(w), true);
  assert.strictEqual(w.Auth.takeFreshSignIn(), true);
  assert.strictEqual(w.Auth.takeFreshSignIn(), false);
  w.location.hash = '#/board';
  w.Auth.consumeRedirectToken();
  assert.strictEqual(w.Auth.takeFreshSignIn(), false);
});

test('signing in again after an expired session counts', () => {
  const w = authWin();
  w.Auth.signInAgain();
  comeBack(w);
  assert.strictEqual(w.Auth.takeFreshSignIn(), true);
});

test('turning on edit access is not a login, even after an abandoned sign-in', () => {
  const w = authWin();
  w.Auth.signIn('');
  w.Auth.requestWriteAccess();
  assert.strictEqual(comeBack(w), true);
  assert.strictEqual(w.Auth.takeFreshSignIn(), false);
});

test('a rejected redirect is not a login', () => {
  const w = authWin();
  w.Auth.signIn('');
  assert.strictEqual(comeBack(w, { state: 'forged' }), false);
  assert.strictEqual(w.Auth.takeFreshSignIn(), false);
});

// ── Browser: the request ───────────────────────────────────────────────────
function signedIn(fetch) {
  const w = authWin();
  w.console = { warn() {}, log() {} };
  w.fetch = fetch;
  w.Auth.signIn('');
  comeBack(w);
  return w;
}

test('one sign-in sends one login request, as a CORS-simple post', async () => {
  const calls = [];
  const w = signedIn(async (url, o) => { calls.push([url, o]); return { ok: true, json: async () => ({ ok: true }) }; });
  assert.strictEqual(await w.LoginLog.record(), true);
  assert.strictEqual(await w.LoginLog.record(), false);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][0], 'https://x/exec');
  assert.match(calls[0][1].headers['Content-Type'], /^text\/plain/);
  assert.deepStrictEqual(JSON.parse(calls[0][1].body), { action: 'login', token: 'tok' });
});

test('failures are swallowed: offline, HTTP error, refused, not JSON', async () => {
  for (const f of [
    async () => { throw new Error('offline'); },
    async () => ({ ok: false, status: 500 }),
    async () => ({ ok: true, json: async () => ({ ok: false, error: 'no code' }) }), // script not redeployed yet
    async () => ({ ok: true, json: async () => { throw new SyntaxError('<html>'); } }),
  ]) assert.strictEqual(await signedIn(f).LoginLog.record(), false);
});

test('no web app configured: no request', async () => {
  const w = signedIn(async () => { throw new Error('should not be called'); });
  w.PORTAL_CONFIG.ROOMS_URL = '';
  assert.strictEqual(await w.LoginLog.record(), false);
});

// ── Boot: only members are logged, and entry never waits ───────────────────
async function boot(me) {
  const els = {};
  const el = (id) => (els[id] = els[id] || { hidden: false, innerHTML: '', style: {}, addEventListener() {}, querySelector: (s) => el(s) });
  let ready;
  const w = baseWindow({
    console: { log() {}, warn() {}, error() {} },
    location: { hash: '', search: '', reload() {} },
    PORTAL_CONFIG: { OAUTH_CLIENT_ID: 'id' },
    Router: { groupsFor: () => [], start() { w.started = true; } },
    UI: { esc: String, enableInfoPopovers() {}, skeleton: () => '', isSessionExpired: () => false, loadError: () => '' },
    Auth: { consumeRedirectToken: () => true, ensureToken: async () => ({}), ensureEmail: async () => 'a@x', getEmail: () => 'a@x' },
    Store: { hydrate: async () => ({ transactions: [], members: [], prices: { dates: [] } }), whoami: () => me },
    LoginLog: { record() { w.logged = (w.logged || 0) + 1; return new Promise(() => {}); } },
  });
  w.document.getElementById = el;
  w.document.addEventListener = (t, f) => { if (t === 'DOMContentLoaded') ready = f; };
  vm.createContext(w);
  load(w, 'app.js');
  ready();
  await new Promise((r) => setTimeout(r, 20));
  return w;
}

test('a member enters even while the log request hangs', async () => {
  const w = await boot({ investorCode: 'HH', role: 'member' });
  assert.strictEqual(w.logged, 1);
  assert.strictEqual(w.started, true);
});

test('an account that is not a member is not logged', async () => {
  const w = await boot(null);
  assert.strictEqual(w.logged, undefined);
  assert.strictEqual(w.started, undefined);
});

test('index.html loads login-log.js after auth.js and before app.js', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'docs', 'index.html'), 'utf8');
  const at = (f) => html.indexOf(`./js/${f}?v=`);
  assert.ok(at('auth.js') > 0 && at('auth.js') < at('login-log.js') && at('login-log.js') < at('app.js'));
});

// ── Apps Script: the write ─────────────────────────────────────────────────
const CLIENT = '872440185175-io8gmos8q04sq7jdt99ubeb16hbopv47.apps.googleusercontent.com';

function script({ email = 'jc@x.no', aud = CLIENT, rows, maxCols = 26, locked = false, failWrite = false } = {}) {
  const grid = rows || [['Email', 'InvestorCode', 'Role'], ['hh@x.no', 'HH', 'admin'], ['JC@x.no ', 'JC', 'member']];
  const s = { grid, writes: [], maxCols, released: 0, now: '2026-12-29 14:05:00' };
  const sheet = {
    getDataRange: () => ({ getValues: () => { const n = Math.max(...grid.map((r) => r.length)); return grid.map((r) => Array.from({ length: n }, (_, i) => r[i] ?? '')); } }),
    getMaxColumns: () => s.maxCols,
    insertColumnAfter: () => { s.maxCols += 1; },
    getRange(r, c) {
      if (c > s.maxCols) throw new Error('outside the sheet');
      return {
        setNumberFormat() { return this; },
        setValue(v) { if (failWrite) throw new Error('protected'); s.writes.push([r, c, v]); grid[r - 1][c - 1] = v; return this; },
      };
    },
  };
  const ctx = {
    console: { error() {}, log() {} },
    CacheService: { getScriptCache: () => ({ get: () => null, put() {} }) },
    LockService: { getScriptLock: () => ({ waitLock() { if (locked) throw new Error('timeout'); }, releaseLock() { s.released += 1; } }) },
    ContentService: { MimeType: {}, createTextOutput: (t) => ({ setMimeType() { return this; }, getContent: () => t }) },
    UrlFetchApp: { fetch: () => ({ getResponseCode: () => (email ? 200 : 401), getContentText: () => JSON.stringify({ aud, email, email_verified: 'true' }) }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: (n) => (n === 'Members' ? sheet : null) }) },
    Utilities: { formatDate: (_d, tz) => { s.tz = tz; return s.now; }, getUuid: () => 'u' },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8'), ctx);
  s.login = (extra) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action: 'login', token: 't', ...extra }) } }).getContent());
  return s;
}

test('the first login adds the column and stamps only that member', () => {
  const s = script();
  assert.deepStrictEqual(s.login(), { ok: true });
  assert.deepStrictEqual(s.writes, [[1, 4, 'LastLogin'], [3, 4, '2026-12-29 14:05:00']]);
  assert.strictEqual(s.tz, 'Europe/Oslo');
  assert.strictEqual(s.released, 1);
});

test('the next login overwrites the time and does not add a second column', () => {
  const s = script();
  s.login();
  s.writes.length = 0;
  s.now = '2026-12-30 09:00:00';
  s.login();
  assert.deepStrictEqual(s.writes, [[3, 4, '2026-12-30 09:00:00']]);
});

test('an existing column is found by header, wherever it is', () => {
  const s = script({ rows: [[' lastlogin ', 'investorcode', 'email'], ['', 'JC', 'jc@x.no']] });
  s.login();
  assert.deepStrictEqual(s.writes, [[2, 1, '2026-12-29 14:05:00']]);
});

test('a tab with no spare columns gets one', () => {
  const s = script({ maxCols: 3 });
  assert.strictEqual(s.login().ok, true);
  assert.strictEqual(s.maxCols, 4);
});

test('nothing is written without a verified token for this app and a member row', () => {
  for (const [opts, error] of [[{ email: null }, 'not signed in'], [{ aud: 'other-app' }, 'not signed in'], [{ email: 'stranger@x.no' }, 'not a member']]) {
    const s = script(opts);
    assert.deepStrictEqual(s.login({ email: 'hh@x.no', pass: 'p', hostPass: 'p' }), { ok: false, error });
    assert.deepStrictEqual(s.writes, []);
  }
});

test('a busy or protected sheet gives a clean error', () => {
  assert.deepStrictEqual(script({ locked: true }).login(), { ok: false, error: 'busy' });
  const s = script({ failWrite: true });
  assert.deepStrictEqual(s.login(), { ok: false, error: 'could not record login' });
  assert.strictEqual(s.released, 1);
});
