const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { baseWindow, load, ROOT } = require('./harness');

// The company name lives in config.js only, so a new company is one edit.

test('no file but config.js names the company', () => {
  const w = baseWindow();
  vm.createContext(w);
  load(w, 'config.js');
  const { COMPANY_NAME, COMPANY_SHORT_NAME } = w.PORTAL_CONFIG;
  assert.ok(COMPANY_NAME && COMPANY_SHORT_NAME);
  const docs = path.join(ROOT, '..');
  const hits = fs.readdirSync(docs, { recursive: true }).map(String)
    .filter((f) => /\.(js|html|css)$/.test(f) && !f.endsWith('config.js'))
    .filter((f) => fs.readFileSync(path.join(docs, f), 'utf8').toLowerCase().includes(COMPANY_SHORT_NAME.toLowerCase()));
  assert.deepStrictEqual(hits, []);
});

async function accounting(names) {
  const files = [];
  const handlers = [];
  const buttons = ['sb', 'hb', 'nordnet'].map((csv) => ({ dataset: { csv }, addEventListener: (_t, f) => handlers.push(f) }));
  const node = () => ({ innerHTML: '', style: {}, addEventListener() {}, querySelectorAll: (s) => (s === 'button[data-csv]' ? buttons : []), querySelector: () => node() });
  const kids = { '#acc-root': node(), '#year-picker-mount': node(), '#meta-line': node() };
  const data = { 'SB, 31': [['Kontonr', 'Kontonavn', 'IB', 'UB'], [1920, 'Bank', 0, 5]], 'HB, 31': [['Bilagsnr', 'Kontonr', 'Debet']] };
  const w = baseWindow({
    Views: {},
    PORTAL_CONFIG: { ACCOUNTING_SHEET_ID: 's', ACCOUNTING_TABS: { dnbRaw: 'D', nordnetRaw: 'N' }, ACCOUNTING_CURRENT_YEAR: 2031, ...names },
    Auth: { getEmail: () => 'a@example.test' },
    UI: { esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'), skeleton: () => 'Loading', infoIcon: () => '', table: () => '' },
    Sheet: {
      listTabs: async () => Object.keys(data).map((title) => ({ title })),
      batchGet: async (t) => Object.fromEntries(t.map((n) => [n, data[n]])),
    },
  });
  vm.createContext(w);
  load(w, 'parsers.js', 'format.js', 'bank-rules.js', 'accounting.js', 'books.js', 'calculated-books.js', 'views/accounting.js');
  w.Accounting.downloadCsv = (name) => files.push(name);
  const el = { innerHTML: '', querySelector: (s) => kids[s] };
  await w.Views.accounting(el, { me: { displayName: 'T' } });
  for (let i = 0; i < 50 && !handlers.length; i++) await new Promise((r) => setImmediate(r));
  handlers.slice(0, 3).forEach((f) => f());
  return { shell: el.innerHTML, files };
}

test('Accounting: heading and all three downloads use the configured name', async () => {
  const { shell, files } = await accounting({ COMPANY_NAME: 'Åse & Co <AS>', COMPANY_SHORT_NAME: 'Åse & Co' });
  assert.match(shell, /Accounting — Åse &amp; Co &lt;AS>/);
  assert.deepStrictEqual(files, ['åse-co-saldobalanse-2031.csv', 'åse-co-hovedbok-2031.csv', 'åse-co-nordnet-aksjer-2031.csv']);
});

test('Accounting: no name set still works', async () => {
  const { shell, files } = await accounting({});
  assert.match(shell, /<h2>Accounting /);
  assert.doesNotMatch(shell, /undefined/);
  assert.strictEqual(files[0], 'portal-saldobalanse-2031.csv');
});
