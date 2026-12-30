const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const doc = (f) => fs.readFileSync(path.join(__dirname, '..', 'docs', f), 'utf8');

// Google requires a public privacy policy, linked from the home page.
test('the sign-in screen links to a privacy policy that opens without signing in', () => {
  const html = doc('index.html');
  const gate = html.slice(html.indexOf('id="auth-gate"'), html.indexOf('id="shell"'));
  assert.match(gate, /href="\.\/privacy\.html"/);
  const policy = doc('privacy.html');
  assert.match(policy, /Privacy policy/);
  assert.doesNotMatch(policy, /<script/);
});
