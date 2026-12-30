const test = require('node:test');
const assert = require('node:assert');
const vm = require('vm');
const { baseWindow, load } = require('./harness');

// Google should ask as little as possible: approval survives signing out, and
// write access is only requested when someone turns on editing.

const READ = 'openid email https://www.googleapis.com/auth/spreadsheets.readonly';
const WRITE = 'openid email https://www.googleapis.com/auth/spreadsheets';

function win() {
  const nav = [];
  const calls = [];
  const w = baseWindow({
    PORTAL_CONFIG: { OAUTH_CLIENT_ID: 'id', OAUTH_SCOPE: READ, OAUTH_SCOPE_WRITE: WRITE },
    location: { hash: '#/admin', search: '', origin: 'http://x', pathname: '/', assign: (u) => nav.push(new URL(u).searchParams) },
    history: { replaceState() {} },
    fetch: async (u) => { calls.push(u); return { ok: true, json: async () => ({ email: 'a@example.test' }) }; },
  });
  vm.createContext(w);
  load(w, 'auth.js');
  return { w, nav, calls };
}
function comeBack(w, scope) {
  w.location.hash = `#access_token=tok&expires_in=3600&scope=${encodeURIComponent(scope)}&state=${w.sessionStorage.getItem('portal.oauth_state')}`;
  return w.Auth.consumeRedirectToken();
}

test('login asks for read access only', () => {
  const { w, nav } = win();
  w.Auth.signIn('');
  assert.strictEqual(nav[0].get('scope'), READ);
  assert.strictEqual(nav[0].get('prompt'), 'select_account');
});

test('signing out forgets the token here but keeps the approval at Google', async () => {
  const { w, calls } = win();
  w.Auth.signIn('');
  comeBack(w, READ);
  await w.Auth.ensureEmail();
  calls.length = 0;
  await w.Auth.signOut();
  assert.deepStrictEqual(calls, []);
  assert.strictEqual(w.Auth.getEmail(), null);
  await assert.rejects(w.Auth.accessToken(), /unauthenticated/);
});

test('turning on editing asks for write access without forcing consent or an account choice', async () => {
  const { w, nav } = win();
  w.Auth.signIn('');
  comeBack(w, READ);
  await w.Auth.ensureEmail();
  assert.strictEqual(w.Auth.hasWriteScope(), false);
  w.location.hash = '#/admin';
  w.Auth.requestWriteAccess();
  assert.strictEqual(nav[1].get('scope'), WRITE);
  assert.strictEqual(nav[1].get('prompt'), null);
  assert.strictEqual(nav[1].get('login_hint'), 'a@example.test');
  assert.strictEqual(w.sessionStorage.getItem('portal.oauth_return'), '#/admin');
});

test('when Google returns earlier write approval at login, editing needs no second trip', () => {
  const { w, nav } = win();
  w.Auth.signIn('');
  assert.strictEqual(nav[0].get('include_granted_scopes'), 'true');
  comeBack(w, WRITE);
  assert.strictEqual(w.Auth.hasWriteScope(), true);
});
