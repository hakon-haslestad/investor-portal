/**
 * Investor Portal — price feed.
 *
 * Bound Apps Script for the club's Google Sheet. Maintains two tabs:
 *
 *   Securities   — security master: ticker, name, aliases, isin, currency,
 *                  exchange, source, status, soldDate, notes.
 *   StockPrices  — date × ticker matrix of closes in the security's native
 *                  currency, plus FX columns (CUR:USDNOK, CUR:SEKNOK, …).
 *
 * Entry points (run from the Apps Script editor):
 *   setupTabs()    — one-time: create Securities/StockPrices/_scratch/_log
 *                    and seed Securities from the Nordnet transaction log.
 *   resolveTickers() — fill in missing tickers by looking up each row's
 *                    ISIN via Yahoo's search API. Run after setupTabs.
 *   backfill()     — one-time: historical closes per ticker from its first
 *                    transaction date. Idempotent; never overwrites cells.
 *   dailyFetch()   — the trigger entry point. Held stocks daily; sold stocks
 *                    daily until SOLD_TAIL_DAYS after the sale, then stop.
 *   setupTrigger() — one-time: install the daily 18:00 (Oslo) trigger.
 *
 * Only static values are ever written to StockPrices — GOOGLEFINANCE
 * formulas are evaluated in the hidden _scratch tab and replaced by their
 * value, because formulas recalculate and would not preserve history.
 */

var TZ = 'Europe/Oslo';

var TABS = {
  transactions: 'Rådata fra nordnet',
  securities: 'Securities',
  prices: 'StockPrices',
  scratch: '_scratch',
  log: '_log',
};

var SEC_HEADERS = ['ticker', 'name', 'aliases', 'isin', 'currency', 'exchange', 'source', 'status', 'soldDate', 'notes', 'lastChecked'];

// How long to keep fetching a sold stock, and how often.
//
// This is what the portal's Back Trading game reads: it judges a sell at 5,
// 20, 60, 120 and 250 TRADING days after the exit, which needs about 350
// calendar days of closes afterwards. The old 183-day/weekly setting could
// not answer the 120- or 250-day horizons at all, and made even the 5-day one
// land on a close up to a week stale.
//
// Raising the tail is retroactive: backfill() refetches each non-expired
// security from its first transaction date, so re-running it after this change
// pulls in the post-exit history that was never captured.
var SOLD_TAIL_DAYS = 400; // ~13 months — one year of horizons plus slack
var SOLD_FETCH_EVERY_DAYS = 1; // daily, so a horizon lands on its actual date

// Suggested mappings for securities we already know. Keyed by lowercased
// Nordnet display name. GOOGLEFINANCE has no Oslo Børs coverage, so .OL
// symbols go through Yahoo; Stockholm/Xetra go through GOOGLEFINANCE.
var KNOWN = {
  'equinor': { ticker: 'EQNR.OL', currency: 'NOK', exchange: 'OSL', source: 'yahoo' },
  'dnb bank asa': { ticker: 'DNB.OL', currency: 'NOK', exchange: 'OSL', source: 'yahoo' },
  'dnb bank': { ticker: 'DNB.OL', currency: 'NOK', exchange: 'OSL', source: 'yahoo' },
  'salmar': { ticker: 'SALM.OL', currency: 'NOK', exchange: 'OSL', source: 'yahoo' },
  'kitron': { ticker: 'KIT.OL', currency: 'NOK', exchange: 'OSL', source: 'yahoo' },
  'crayon group holding': { ticker: 'CRAYN.OL', currency: 'NOK', exchange: 'OSL', source: 'yahoo' },
  'bewi': { ticker: 'BEWI.OL', currency: 'NOK', exchange: 'OSL', source: 'yahoo' },
  'storskogen group ab ser. b': { ticker: 'STOR-B.ST', currency: 'SEK', exchange: 'STO', source: 'googlefinance', gfSymbol: 'STO:STOR-B' },
  'storskogen b': { ticker: 'STOR-B.ST', currency: 'SEK', exchange: 'STO', source: 'googlefinance', gfSymbol: 'STO:STOR-B' },
  'hellofresh se': { ticker: 'HFG.DE', currency: 'EUR', exchange: 'ETR', source: 'googlefinance', gfSymbol: 'ETR:HFG' },
  'gentoo media inc.': { ticker: 'G2GGM.OL', currency: 'NOK', exchange: 'OSL', source: 'yahoo' },
  'gentoo media': { ticker: 'G2GGM.OL', currency: 'NOK', exchange: 'OSL', source: 'yahoo' },
};

// FX pairs fetched as CUR:<PAIR> columns whenever any non-expired security
// reports in that currency. Always via GOOGLEFINANCE (solid FX coverage).
var FX_CURRENCIES = ['USD', 'SEK', 'EUR', 'DKK', 'GBP'];

// Benchmark index column for the portal's "Club return vs OSEBX". One column,
// IDX:OSEBX, a plain close series like the stocks. One Yahoo symbol only: a
// fallback to another index would splice two different levels into the column.
// If it fails the error is logged and the column skipped; edit it here if
// Yahoo renames the index.
var INDEX_COLUMN = 'IDX:OSEBX';
var INDEX_SYMBOL = 'OSEBX.OL';

// ─── Entry points ──────────────────────────────────────────────────────────

function setupTabs() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sec = ensureTab_(ss, TABS.securities, SEC_HEADERS);
  ensureTab_(ss, TABS.prices, ['date']);
  ensureTab_(ss, TABS.scratch, null, true);
  ensureTab_(ss, TABS.log, ['timestamp', 'context', 'ticker', 'message'], true);
  seedSecurities_(ss, sec);
}

// Resolve missing tickers from ISINs via Yahoo's search endpoint. Fills
// ticker/exchange/currency on every Securities row that has an ISIN but no
// ticker, and stamps notes with what happened. Safe to re-run — it never
// touches a row that already has a ticker.
function resolveTickers() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(TABS.securities);
  var securities = readSecurities_(ss);
  var resolved = 0, missed = 0;
  securities.forEach(function (s) {
    if (s.ticker || !s.isin || s.status === 'ignore' || s.status === 'delisted') return;
    try {
      var hit = yahooLookupByIsin_(s.isin);
      if (hit) {
        // ticker | name | aliases | isin | currency | exchange | source | status | soldDate | notes
        sheet.getRange(s.row, 1).setValue(hit.symbol);
        var cur = currencyForSymbol_(hit.symbol);
        if (cur) sheet.getRange(s.row, 5).setValue(cur);
        if (hit.exchange) sheet.getRange(s.row, 6).setValue(hit.exchange);
        sheet.getRange(s.row, 7).setValue(yahooCoveredByGf_(hit) ? 'googlefinance' : 'yahoo');
        sheet.getRange(s.row, 10).setValue('auto-resolved from ISIN (' + (hit.name || '') + ') — verify');
        resolved++;
      } else {
        sheet.getRange(s.row, 10).setValue('REVIEW: ISIN ' + s.isin + ' not found on Yahoo — fill ticker manually');
        missed++;
      }
      Utilities.sleep(800); // be polite to the search endpoint (429s otherwise)
    } catch (e) {
      log_(ss, 'resolveTickers', s.name, String(e));
      missed++;
    }
  });
  log_(ss, 'resolveTickers', '', resolved + ' resolved, ' + missed + ' need manual review');
}

function yahooLookupByIsin_(isin) {
  var data = yahooFetchJson_('https://query1.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(isin) +
    '&quotesCount=6&newsCount=0', 'search ' + isin);
  var quotes = (data.quotes || []).filter(function (q) {
    return q.symbol && (q.quoteType === 'EQUITY' || !q.quoteType);
  });
  if (!quotes.length) return null;
  // Prefer the listing on the security's home exchange (ISIN prefix ~ country):
  // NO→.OL, SE→.ST, DK→.CO, DE→.DE/.F, FI→.HE. Fall back to the first hit.
  var SUFFIX = { NO: '.OL', SE: '.ST', DK: '.CO', DE: '.DE', FI: '.HE' };
  var want = SUFFIX[isin.slice(0, 2).toUpperCase()];
  var best = want ? quotes.filter(function (q) { return q.symbol.slice(-want.length) === want; })[0] : null;
  var q = best || quotes[0];
  return { symbol: q.symbol, exchange: q.exchange || '', name: q.shortname || q.longname || '' };
}

// GOOGLEFINANCE covers Stockholm/Xetra/Copenhagen/Helsinki but not Oslo Børs.
function yahooCoveredByGf_(hit) {
  var sym = hit.symbol || '';
  return /\.(ST|DE|F|CO|HE)$/.test(sym);
}

// Quote currency implied by the Yahoo symbol's exchange suffix. A bare
// symbol (no suffix) is a US listing → USD.
function currencyForSymbol_(symbol) {
  var m = /\.([A-Z]+)$/.exec(symbol || '');
  if (!m) return 'USD';
  return { OL: 'NOK', ST: 'SEK', CO: 'DKK', DE: 'EUR', F: 'EUR', HE: 'EUR', L: 'GBP' }[m[1]] || '';
}

// Make sure the Securities tab has every column (older installs predate
// lastChecked). Appends missing headers at the end of row 1.
function ensureSecColumns_(ss) {
  var sheet = ss.getSheetByName(TABS.securities);
  if (!sheet) return;
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  var hdr = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
  SEC_HEADERS.forEach(function (h, i) {
    if (hdr.indexOf(h) === -1 && i >= hdr.length) sheet.getRange(1, i + 1).setValue(h);
  });
}

function dailyFetch() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureSecColumns_(ss);

  // Self-maintenance: a security bought since the last run gets seeded from
  // its ISIN, its ticker resolved, and its history backfilled — no manual
  // setupTabs/resolveTickers/backfill needed for new buys. Both helpers are
  // cheap no-ops when there's nothing new.
  seedSecurities_(ss, ss.getSheetByName(TABS.securities));
  resolveTickers();

  var securities = readSecurities_(ss);
  refreshSoldState_(ss, securities);
  var today = isoDate_(new Date());

  // Auto-backfill columns that have no history yet (newly resolved tickers,
  // and their FX pair if it's new too). Capped per run for time safety —
  // leftovers are picked up tomorrow.
  autoBackfillNew_(ss, securities);

  var list = fetchListFor_(ss, securities, today);
  if (!list.length) { log_(ss, 'dailyFetch', '', 'nothing to fetch today'); return; }
  var values = {};
  list.forEach(function (item) {
    try {
      var px = fetchQuote_(item);
      if (px != null) values[item.column] = px;
      else log_(ss, 'dailyFetch', item.column, 'no value from ' + item.source);
    } catch (e) {
      log_(ss, 'dailyFetch', item.column, String(e));
    }
  });
  writeRow_(ss, today, values);
  var misses = list.length - Object.keys(values).length;
  if (misses > 0) log_(ss, 'dailyFetch', '', misses + '/' + list.length + ' fetches failed');
  stampSecurities_(ss, securities, list, values);
}

// Script-maintained bookkeeping on the Securities tab: `lastChecked` gets a
// timestamp on every row the run evaluated, and `notes` reflects the row's
// current health (empty = healthy). A manual `gf=EXCH:SYM` token in notes is
// always preserved.
function stampSecurities_(ss, securities, fetchList, values) {
  var sheet = ss.getSheetByName(TABS.securities);
  if (!sheet || !securities.length) return;
  var now = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
  var attempted = {};
  fetchList.forEach(function (item) { if (item.column.indexOf('CUR:') !== 0) attempted[item.column] = true; });
  securities.forEach(function (s) {
    var gf = /gf=[^\s;]+/.exec(s.notes || '');
    var msg;
    if (s.status === 'ignore') msg = 'ignored';
    else if (s.status === 'delisted') msg = 'delisted — valued at 0, not fetched';
    else if (!s.ticker) msg = 'REVIEW: no ticker — fill manually or run resolveTickers';
    else if (s.status === 'expired') msg = 'expired — no longer fetched';
    else if (attempted[s.ticker] && values[s.ticker] != null) msg = '';
    else if (attempted[s.ticker]) msg = '⚠ fetch failed ' + now.slice(0, 10) + ' — see _log';
    else msg = s.status === 'sold' ? 'sold — weekly check' : '';
    var note = (gf ? gf[0] + (msg ? ' · ' : '') : '') + msg;
    sheet.getRange(s.row, 10, 1, 2).setValues([[note, now]]);
  });
}

var AUTO_BACKFILL_MAX_PER_RUN = 4;

function autoBackfillNew_(ss, securities) {
  var firstVals = firstValueDates_(ss);
  var firstTx = firstTransactionDates_(ss);
  var done = 0;
  for (var i = 0; i < securities.length && done < AUTO_BACKFILL_MAX_PER_RUN; i++) {
    var s = securities[i];
    if (!s.ticker || s.status === 'expired' || s.status === 'ignore' || s.status === 'delisted') continue;
    if (firstVals[s.ticker]) continue; // column already has data
    var start = firstTx[s.ticker] || firstTx['*'];
    if (!start) continue;
    try {
      mergeSeries_(ss, s.ticker, fetchHistory_(s, start));
      log_(ss, 'dailyFetch', s.ticker, 'auto-backfilled new security from ' + start);
      done++;
      var cur = (s.currency || 'NOK').toUpperCase();
      if (cur !== 'NOK' && !firstVals['CUR:' + cur + 'NOK']) {
        mergeSeries_(ss, 'CUR:' + cur + 'NOK', fetchFxHistory_(cur, start));
        log_(ss, 'dailyFetch', 'CUR:' + cur + 'NOK', 'auto-backfilled new FX pair');
      }
    } catch (e) {
      log_(ss, 'dailyFetch', s.ticker, 'auto-backfill failed: ' + e);
    }
  }
  if (done > 0) sortPricesByDate_(ss);
}

// Resumable: skips any column whose history is already backfilled (its
// earliest StockPrices value sits within BACKFILL_DONE_SLACK_DAYS of the
// intended start), and stops cleanly before Apps Script's 6-minute cap.
// Just run it again until it logs "backfill complete".
var BACKFILL_TIME_BUDGET_MS = 4.5 * 60 * 1000;
var BACKFILL_DONE_SLACK_DAYS = 10; // start can land on a weekend/holiday

function backfill() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var t0 = Date.now();
  var securities = readSecurities_(ss);
  var firstTx = firstTransactionDates_(ss);
  var firstVals = firstValueDates_(ss);
  var done = 0, skipped = 0, outOfTime = false;

  function isDone(column, start) {
    var first = firstVals[column];
    return first && daysBetween_(start, first) <= BACKFILL_DONE_SLACK_DAYS;
  }
  function timeLeft() { return Date.now() - t0 < BACKFILL_TIME_BUDGET_MS; }

  // Build the work list first (stocks + FX), then chew through it until
  // finished or out of time.
  var jobs = [];
  var globalStart = null;
  securities.forEach(function (s) {
    if (!s.ticker || s.status === 'expired' || s.status === 'ignore' || s.status === 'delisted') return;
    var start = firstTx[s.ticker] || firstTx['*'];
    if (!start) return;
    if (!globalStart || start < globalStart) globalStart = start;
    jobs.push({ column: s.ticker, start: start, fetch: function () { return fetchHistory_(s, start); } });
  });
  if (globalStart) {
    activeCurrencies_(securities).forEach(function (cur) {
      var col = 'CUR:' + cur + 'NOK';
      jobs.push({ column: col, start: globalStart, fetch: function () { return fetchFxHistory_(cur, globalStart); } });
    });
    jobs.push({ column: INDEX_COLUMN, start: globalStart, fetch: function () { return fetchIndexHistory_(globalStart); } });
  }

  for (var i = 0; i < jobs.length; i++) {
    var job = jobs[i];
    if (isDone(job.column, job.start)) { skipped++; continue; }
    if (!timeLeft()) { outOfTime = true; break; }
    try {
      var series = job.fetch();
      mergeSeries_(ss, job.column, series);
      log_(ss, 'backfill', job.column, series.length + ' points from ' + job.start);
      done++;
    } catch (e) {
      log_(ss, 'backfill', job.column, String(e));
    }
  }

  sortPricesByDate_(ss);
  if (outOfTime) {
    log_(ss, 'backfill', '', 'time budget reached after ' + done + ' fetched, ' + skipped +
      ' already done — RUN backfill AGAIN to continue');
  } else {
    log_(ss, 'backfill', '', 'backfill complete: ' + done + ' fetched, ' + skipped + ' already done');
  }
}

// Earliest date with a value, per StockPrices column.
function firstValueDates_(ss) {
  var sheet = ss.getSheetByName(TABS.prices);
  if (!sheet) return {};
  var data = sheet.getDataRange().getValues();
  if (data.length < 2) return {};
  var headers = data[0].map(String);
  var out = {};
  for (var c = 1; c < headers.length; c++) {
    if (!headers[c]) continue;
    for (var r = 1; r < data.length; r++) {
      if (data[r][c] !== '' && data[r][c] != null) { out[headers[c]] = isoDate_(data[r][0]); break; }
    }
  }
  return out;
}

function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'dailyFetch') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('dailyFetch').timeBased().everyDays(1).atHour(18).create();
}

// ─── Securities master ─────────────────────────────────────────────────────

function readSecurities_(ss) {
  var sheet = ss.getSheetByName(TABS.securities);
  if (!sheet) throw new Error('Run setupTabs() first — no Securities tab');
  var rows = sheet.getDataRange().getValues();
  var out = [];
  for (var i = 1; i < rows.length; i++) {
    var r = rows[i];
    if (!r[0] && !r[1]) continue;
    out.push({
      row: i + 1,
      ticker: String(r[0] || '').trim(),
      name: String(r[1] || '').trim(),
      aliases: String(r[2] || '').split(';').map(function (a) { return a.trim().toLowerCase(); }).filter(String),
      isin: String(r[3] || '').trim(),
      currency: String(r[4] || 'NOK').trim().toUpperCase(),
      exchange: String(r[5] || '').trim(),
      source: String(r[6] || 'yahoo').trim().toLowerCase(),
      status: String(r[7] || 'held').trim().toLowerCase(),
      soldDate: r[8] ? isoDate_(r[8]) : '',
      notes: String(r[9] || ''),
    });
  }
  return out;
}

// Seed Securities from the transaction log, keyed by ISIN. Nordnet exports
// carry no tickers, and the same security shows up under different names
// across eras (short codes like "SALM" in old exports, "SalMar" in new
// ones) — the ISIN is the stable identity. One row per ISIN; every name
// variant seen in the log becomes an alias. Names without an ISIN seed one
// row per distinct name. Existing rows are left untouched (new name
// variants of an already-seeded ISIN are appended to its aliases).
function seedSecurities_(ss, sheet) {
  var existing = readSecurities_(ss);
  var seenName = {}, byIsinRow = {};
  existing.forEach(function (s) {
    seenName[s.name.toLowerCase()] = true;
    s.aliases.forEach(function (a) {
      seenName[a] = true;
      // Retired ISINs listed as aliases (merged eras) count as seeded too.
      if (ISIN_RE.test(a.toUpperCase())) byIsinRow[a.toUpperCase()] = s;
    });
    if (s.isin) byIsinRow[s.isin.toUpperCase()] = s;
  });

  // Group log names by ISIN, keeping the order variants first appeared.
  var byIsin = {}, noIsin = {};
  readTransactions_(ss).forEach(function (t) {
    if (!t.security) return;
    var isin = (t.isin || '').toUpperCase();
    if (isin) {
      var g = byIsin[isin] || (byIsin[isin] = { names: [], seen: {} });
      if (!g.seen[t.security.toLowerCase()]) { g.seen[t.security.toLowerCase()] = true; g.names.push(t.security); }
    } else if (!noIsin[t.security.toLowerCase()]) {
      noIsin[t.security.toLowerCase()] = t.security;
    }
  });

  var appended = 0, aliased = 0;
  Object.keys(byIsin).forEach(function (isin) {
    var names = byIsin[isin].names;
    var row = byIsinRow[isin];
    if (row) {
      // ISIN already seeded — just add any new name variants as aliases.
      var fresh = names.filter(function (n) {
        var k = n.toLowerCase();
        return k !== row.name.toLowerCase() && row.aliases.indexOf(k) === -1;
      });
      if (fresh.length) {
        var all = row.aliases.concat(fresh.map(function (n) { return n.toLowerCase(); }));
        sheet.getRange(row.sourceRow || row.row, 3).setValue(all.join(';'));
        aliased += fresh.length;
      }
      return;
    }
    // Prefer the longest name as the display name (full names beat codes);
    // every other variant becomes an alias.
    var display = names.slice().sort(function (a, b) { return b.length - a.length; })[0];
    var aliases = names.filter(function (n) { return n !== display; })
      .map(function (n) { return n.toLowerCase(); });
    var known = null;
    names.forEach(function (n) { if (!known && KNOWN[n.toLowerCase()]) known = KNOWN[n.toLowerCase()]; });
    known = known || {};
    sheet.appendRow([
      known.ticker || '',
      display,
      aliases.join(';'),
      isin,
      known.currency || 'NOK',
      known.exchange || '',
      known.source || 'yahoo',
      'held',
      '',
      known.ticker ? '' : 'run resolveTickers to fill ticker from ISIN',
    ]);
    appended++;
  });

  // Names with no ISIN anywhere in the log — seed per name, needs manual fill.
  Object.keys(noIsin).forEach(function (key) {
    if (seenName[key]) return;
    var known = KNOWN[key] || {};
    sheet.appendRow([
      known.ticker || '', noIsin[key], '', '',
      known.currency || 'NOK', known.exchange || '', known.source || 'yahoo',
      'held', '',
      known.ticker ? '' : 'REVIEW: no ISIN in log — fill ticker/currency/source',
    ]);
    appended++;
  });
  log_(ss, 'setupTabs', '', 'seeded ' + appended + ' securities (' + aliased + ' aliases added); now run resolveTickers');
}

// Transaction-type classification — MUST mirror docs/js/ledger.js exactly,
// otherwise the Apps Script's held/sold view drifts from the portal's.
var BUY_TYPES = ['KJØPT', 'BYTTE INNLEGG VP', 'BYTE INLÄGG VP', 'TEGNING INNLEGG VP',
  'TEGNING LIKVID', 'EMISJON INNLEGG VP', 'TILDELING INNLEGG RE', 'UTSKILLING FISJON IN',
  'SPLITT INNLEGG VP', 'UTBYTTE INNLEGG VP', 'INNLEGG OVERFØRING', 'INNL. VP LIKVID'];
var SELL_TYPES = ['SALG', 'BYTTE UTTAK VP', 'BYTTE UTTAK VERDIPAPIR', 'INNLØSN. UTTAK VP',
  'SLETTING UTTAK VP', 'EMISJON UTTAK VP', 'SPLITT UTTAK VP', 'TEGNING UTTAK RETTER'];
var REALIZING_SELL_TYPES = ['SALG', 'INNLØSN. UTTAK VP', 'SLETTING UTTAK VP'];
// Cash-settlement legs (redemption/subscription cash rows) — the quantity on
// these rows is a reference, not a share movement. Never replay their qty.
var CASH_LEG_TYPES = ['INNL. VP LIKVID', 'TEGNING LIKVID'];

// Replay the Nordnet log per security to maintain status/soldDate.
// qty reaches 0 → sold (soldDate = last realizing sell date);
// sold more than SOLD_TAIL_DAYS ago → expired; bought again → held.
function refreshSoldState_(ss, securities) {
  var txs = readTransactions_(ss);
  // Keyed by the Securities sheet row so ticker-less rows (REVIEW seeds,
  // rights/BTA lines) get their status maintained too — they used to sit
  // on the seeded 'held' forever even when sold years ago.
  var byRow = {};
  var match = matcherFor_(securities);
  txs.forEach(function (t) {
    var s = match(t);
    if (!s) return;
    var b = byRow[s.row] || (byRow[s.row] = { qty: 0, lastSell: '' });
    var type = String(t.type || '').toUpperCase();
    if (CASH_LEG_TYPES.indexOf(type) !== -1) return; // cash leg — no shares move
    var qty = Math.abs(Number(t.qty) || 0);
    if (BUY_TYPES.indexOf(type) !== -1) b.qty += qty;
    if (SELL_TYPES.indexOf(type) !== -1) {
      b.qty -= qty;
      if (REALIZING_SELL_TYPES.indexOf(type) !== -1 && t.date) b.lastSell = t.date;
    }
  });
  var sheet = ss.getSheetByName(TABS.securities);
  var today = new Date();
  securities.forEach(function (s) {
    // 'ignore' and 'delisted' are set by hand; the replay never overwrites them.
    if (s.status === 'ignore' || s.status === 'delisted') return;
    var b = byRow[s.row];
    if (!b) return;
    var held = b.qty > 0.0001;
    var next = s.status, nextSold = s.soldDate;
    if (held && s.status !== 'held') { next = 'held'; nextSold = ''; }
    if (!held && s.status === 'held') { next = 'sold'; nextSold = b.lastSell || isoDate_(today); }
    if (!held && nextSold && daysBetween_(nextSold, isoDate_(today)) > SOLD_TAIL_DAYS) next = 'expired';
    if (next !== s.status || nextSold !== s.soldDate) {
      sheet.getRange(s.row, 8, 1, 2).setValues([[next, nextSold]]);
      s.status = next; s.soldDate = nextSold;
    }
  });
}

function aliasMap_(securities) {
  var map = {};
  securities.forEach(function (s) {
    map[s.name.toLowerCase()] = s;
    s.aliases.forEach(function (a) { map[a] = s; });
  });
  return map;
}

// Match a transaction to a Securities row: ISIN first (the stable key in
// Nordnet exports), name/alias as fallback for rows that predate ISINs.
// Aliases that LOOK like ISINs (e.g. a company's old ISIN after a re-listing
// or ticker change) also register as ISIN keys — put the retired ISIN in the
// surviving row's aliases to merge the two eras.
var ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
function matcherFor_(securities) {
  var byIsin = {};
  securities.forEach(function (s) {
    if (s.isin) byIsin[s.isin.toUpperCase()] = s;
    s.aliases.forEach(function (a) {
      var u = a.toUpperCase();
      if (ISIN_RE.test(u)) byIsin[u] = s;
    });
  });
  var byName = aliasMap_(securities);
  return function (t) {
    if (t.isin && byIsin[String(t.isin).toUpperCase()]) return byIsin[String(t.isin).toUpperCase()];
    return byName[String(t.security || '').trim().toLowerCase()] || null;
  };
}

function activeCurrencies_(securities) {
  var set = {};
  securities.forEach(function (s) {
    if (s.status === 'expired' || s.status === 'ignore' || s.status === 'delisted' || !s.ticker) return;
    if (s.currency && s.currency !== 'NOK' && FX_CURRENCIES.indexOf(s.currency) !== -1) set[s.currency] = true;
  });
  return Object.keys(set);
}

// ─── Fetch-list / cadence ──────────────────────────────────────────────────

function fetchListFor_(ss, securities, today) {
  var lastByCol = lastValueDates_(ss);
  var list = [];
  securities.forEach(function (s) {
    if (!s.ticker || s.status === 'expired' || s.status === 'ignore' || s.status === 'delisted') return;
    if (s.status === 'sold') {
      var last = lastByCol[s.ticker];
      // SOLD_FETCH_EVERY_DAYS is 1, so this only skips a same-day re-run.
      if (last && daysBetween_(last, today) < SOLD_FETCH_EVERY_DAYS) return;
      if (s.soldDate && daysBetween_(s.soldDate, today) > SOLD_TAIL_DAYS) return;
    }
    list.push({ column: s.ticker, source: s.source, ticker: s.ticker, gfSymbol: gfSymbolFor_(s) });
  });
  activeCurrencies_(securities).forEach(function (cur) {
    list.push({ column: 'CUR:' + cur + 'NOK', source: 'googlefinance', ticker: cur + 'NOK', gfSymbol: 'CURRENCY:' + cur + 'NOK' });
  });
  list.push({ column: INDEX_COLUMN, source: 'index', ticker: INDEX_SYMBOL, gfSymbol: '' });
  return list;
}

function gfSymbolFor_(s) {
  // notes column may carry "gf=STO:STOR-B" to override; else derive.
  var m = /gf=([^\s;]+)/.exec(s.notes || '');
  if (m) return m[1];
  if (KNOWN[s.name.toLowerCase()] && KNOWN[s.name.toLowerCase()].gfSymbol) return KNOWN[s.name.toLowerCase()].gfSymbol;
  return s.exchange ? s.exchange + ':' + s.ticker.replace(/\.[A-Z]+$/, '') : s.ticker;
}

// ─── Quote fetching ────────────────────────────────────────────────────────

function fetchQuote_(item) {
  if (item.source === 'index') return yahooQuote_(INDEX_SYMBOL);
  if (item.source === 'googlefinance') {
    var v = evalGoogleFinance_('=GOOGLEFINANCE("' + item.gfSymbol + '", "price")');
    if (typeof v === 'number' && isFinite(v)) return v;
    // GF unavailable — fall through to Yahoo. FX pairs use Yahoo's
    // '<PAIR>=X' symbols (e.g. SEKNOK=X).
    if (item.column.indexOf('CUR:') === 0) return yahooQuote_(item.ticker + '=X');
  }
  return yahooQuote_(item.ticker);
}

function evalGoogleFinance_(formula) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var cell = ss.getSheetByName(TABS.scratch).getRange('A1');
  try {
    cell.setFormula(formula);
    SpreadsheetApp.flush();
    for (var i = 0; i < 8; i++) {
      var v = cell.getValue();
      if (typeof v === 'number' && isFinite(v)) return v;
      Utilities.sleep(1000);
    }
    return cell.getValue();
  } finally {
    cell.clearContent();
    SpreadsheetApp.flush();
  }
}

// Fetch JSON from Yahoo with retry + backoff on 429 (rate limit) and 5xx.
// Yahoo throttles bursts — resolveTickers and big backfills hit this.
function yahooFetchJson_(url, label) {
  for (var attempt = 1; attempt <= 4; attempt++) {
    var resp = UrlFetchApp.fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, muteHttpExceptions: true });
    var code = resp.getResponseCode();
    if (code === 200) return JSON.parse(resp.getContentText());
    if (code === 429 || code >= 500) { Utilities.sleep(1500 * attempt * attempt); continue; }
    throw new Error('Yahoo HTTP ' + code + ' for ' + label);
  }
  throw new Error('Yahoo rate-limited (429) after retries for ' + label);
}

function yahooQuote_(symbol) {
  var data = yahooFetchJson_('https://query1.finance.yahoo.com/v8/finance/chart/' +
    encodeURIComponent(symbol) + '?range=1d&interval=1d', symbol);
  var result = data.chart && data.chart.result && data.chart.result[0];
  var px = result && result.meta && result.meta.regularMarketPrice;
  return typeof px === 'number' && isFinite(px) ? px : null;
}

// ─── History (backfill) ────────────────────────────────────────────────────

function fetchHistory_(s, startIso) {
  if (s.source === 'googlefinance') {
    var series = gfHistory_(gfSymbolFor_(s), startIso);
    if (series.length) return series;
  }
  return yahooHistory_(s.ticker, startIso);
}

function fetchIndexHistory_(startIso) {
  return yahooHistory_(INDEX_SYMBOL, startIso);
}

function fetchFxHistory_(cur, startIso) {
  var series = gfHistory_('CURRENCY:' + cur + 'NOK', startIso);
  if (series.length) return series;
  // GF FX unavailable in some locales/contexts — Yahoo covers all pairs.
  return yahooHistory_(cur + 'NOK=X', startIso);
}

function gfHistory_(symbol, startIso) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(TABS.scratch);
  var d = startIso.split('-');
  var range = sheet.getRange('A1');
  try {
    range.setFormula('=GOOGLEFINANCE("' + symbol + '", "close", DATE(' + Number(d[0]) + ',' + Number(d[1]) + ',' + Number(d[2]) + '), TODAY(), "DAILY")');
    SpreadsheetApp.flush();
    Utilities.sleep(1500);
    var values = sheet.getDataRange().getValues();
    var out = [];
    for (var i = 1; i < values.length; i++) { // row 0 = Date/Close headers
      var date = values[i][0], close = values[i][1];
      if (date instanceof Date && typeof close === 'number' && isFinite(close)) out.push([isoDate_(date), close]);
    }
    return out;
  } finally {
    sheet.clearContents();
    SpreadsheetApp.flush();
  }
}

function yahooHistory_(symbol, startIso) {
  var p1 = Math.floor(new Date(startIso + 'T00:00:00Z').getTime() / 1000);
  var p2 = Math.floor(Date.now() / 1000);
  var data = yahooFetchJson_('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) +
    '?period1=' + p1 + '&period2=' + p2 + '&interval=1d', symbol);
  var result = data.chart && data.chart.result && data.chart.result[0];
  if (!result || !result.timestamp) return [];
  var closes = result.indicators.quote[0].close;
  var out = [];
  for (var i = 0; i < result.timestamp.length; i++) {
    var c = closes[i];
    if (typeof c === 'number' && isFinite(c)) out.push([isoDate_(new Date(result.timestamp[i] * 1000)), round4_(c)]);
  }
  return out;
}

// ─── StockPrices writes ────────────────────────────────────────────────────

// Write {column: value} into the row for `dateIso`, creating the row and any
// missing ticker columns. Overwrites same-day values (idempotent re-runs).
function writeRow_(ss, dateIso, values) {
  var sheet = ss.getSheetByName(TABS.prices);
  var headers = headerRow_(sheet);
  Object.keys(values).forEach(function (col) {
    if (headers.indexOf(col) === -1) {
      sheet.getRange(1, headers.length + 1).setValue(col);
      headers.push(col);
    }
  });
  var dates = sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 1), 1).getValues();
  var rowIdx = -1;
  for (var i = 1; i < dates.length; i++) {
    if (isoDate_(dates[i][0]) === dateIso) { rowIdx = i + 1; break; }
  }
  if (rowIdx === -1) {
    rowIdx = sheet.getLastRow() + 1;
    sheet.getRange(rowIdx, 1).setValue(dateIso);
  }
  Object.keys(values).forEach(function (col) {
    sheet.getRange(rowIdx, headers.indexOf(col) + 1).setValue(values[col]);
  });
}

// Merge a [[dateIso, value], …] series into one column. Never overwrites an
// existing non-empty cell. Bulk write (one setValues per column).
function mergeSeries_(ss, column, series) {
  if (!series.length) return;
  var sheet = ss.getSheetByName(TABS.prices);
  var headers = headerRow_(sheet);
  var colIdx = headers.indexOf(column);
  if (colIdx === -1) {
    colIdx = headers.length;
    sheet.getRange(1, colIdx + 1).setValue(column);
  }
  var lastRow = Math.max(sheet.getLastRow(), 1);
  var dates = sheet.getRange(1, 1, lastRow, 1).getValues();
  var rowByDate = {};
  for (var i = 1; i < dates.length; i++) rowByDate[isoDate_(dates[i][0])] = i + 1;
  var newDates = [];
  series.forEach(function (p) { if (!rowByDate[p[0]]) newDates.push(p[0]); });
  if (newDates.length) {
    newDates.sort();
    var startRow = lastRow + 1;
    sheet.getRange(startRow, 1, newDates.length, 1).setValues(newDates.map(function (d) { return [d]; }));
    newDates.forEach(function (d, i) { rowByDate[d] = startRow + i; });
    lastRow += newDates.length;
  }
  var colVals = sheet.getRange(1, colIdx + 1, lastRow, 1).getValues();
  series.forEach(function (p) {
    var r = rowByDate[p[0]];
    if (colVals[r - 1][0] === '' || colVals[r - 1][0] == null) colVals[r - 1][0] = p[1];
  });
  sheet.getRange(1, colIdx + 1, lastRow, 1).setValues(colVals);
}

function sortPricesByDate_(ss) {
  var sheet = ss.getSheetByName(TABS.prices);
  if (sheet.getLastRow() > 2) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, sheet.getLastColumn()).sort({ column: 1, ascending: true });
  }
}

// Full header row INCLUDING blank cells — positions must stay aligned with
// sheet columns (index i ↔ column i+1). Never compact this array: a blank
// header would shift every ticker one column left and silently corrupt the
// matrix on the next write.
function headerRow_(sheet) {
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  return sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
}

function lastValueDates_(ss) {
  var sheet = ss.getSheetByName(TABS.prices);
  var data = sheet.getDataRange().getValues();
  if (data.length < 2) return {};
  var headers = data[0].map(String);
  var out = {};
  for (var c = 1; c < headers.length; c++) {
    if (!headers[c]) continue;
    for (var r = data.length - 1; r >= 1; r--) {
      if (data[r][c] !== '' && data[r][c] != null) { out[headers[c]] = isoDate_(data[r][0]); break; }
    }
  }
  return out;
}

// ─── Transactions ──────────────────────────────────────────────────────────

// Header-keyed read of the Nordnet tab; tolerant of column order changes.
function readTransactions_(ss) {
  var sheet = ss.getSheetByName(TABS.transactions);
  if (!sheet) throw new Error('Missing tab: ' + TABS.transactions);
  var data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];
  var idx = {};
  data[0].forEach(function (h, i) { idx[String(h).trim().toLowerCase()] = i; });
  function col(row, name) { var i = idx[name]; return i == null ? '' : row[i]; }
  var out = [];
  for (var i = 1; i < data.length; i++) {
    var r = data[i];
    out.push({
      date: col(r, 'handelsdag') ? isoDate_(col(r, 'handelsdag')) : '',
      type: col(r, 'transaksjonstype'),
      security: String(col(r, 'verdipapir') || '').trim(),
      isin: String(col(r, 'isin') || '').trim(),
      qty: col(r, 'antall'),
    });
  }
  return out;
}

function firstTransactionDates_(ss) {
  var securities = readSecurities_(ss);
  var match = matcherFor_(securities);
  var out = {};
  readTransactions_(ss).forEach(function (t) {
    if (!t.date) return;
    if (!out['*'] || t.date < out['*']) out['*'] = t.date;
    var s = match(t);
    if (s && (!out[s.ticker] || t.date < out[s.ticker])) out[s.ticker] = t.date;
  });
  return out;
}

// ─── Utilities ─────────────────────────────────────────────────────────────

function ensureTab_(ss, name, headers, hidden) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    if (headers) sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    if (hidden) sheet.hideSheet();
  }
  return sheet;
}

function log_(ss, context, ticker, message) {
  ensureTab_(ss, TABS.log, ['timestamp', 'context', 'ticker', 'message'], true)
    .appendRow([Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'), context, ticker, message]);
}

function isoDate_(d) {
  if (d instanceof Date) return Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
  var s = String(d).trim();
  var m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(s); // dd.mm.yyyy from Nordnet
  if (m) return m[3] + '-' + m[2] + '-' + m[1];
  return s.slice(0, 10);
}

function daysBetween_(isoA, isoB) {
  return Math.round((new Date(isoB) - new Date(isoA)) / 86400000);
}

function round4_(n) { return Math.round(n * 10000) / 10000; }

// ═══════════════════════════════════════════════════════════════════════════
// GAME ROOMS — the web-app half of the script
// ═══════════════════════════════════════════════════════════════════════════
//
// Lets the club play the portal's games across devices: a shared screen hosts,
// everyone answers on their own phone. This is the only part of the script
// that serves HTTP, and rooms are deliberately kept away from the spreadsheet —
// they live in CacheService and expire by themselves. The one request that
// writes to the sheet is `login`, which stamps the caller's own LastLogin.
//
// DEPLOY: Deploy → New deployment → Web app → Execute as: me →
//         Access: anyone. Paste the /exec URL into docs/js/config.js as
//         ROOMS_URL. Editing this file needs a NEW VERSION to take effect.
//
// SECURITY. The deployment is "anyone" because a phone cannot authenticate to
// Apps Script without authorising the script itself, which no one would do at
// a party. It is not, however, an anonymous write surface:
//
//   * every POST carries the caller's Google OAuth access token, which is
//     verified against Google's tokeninfo endpoint — a forged email is not
//     possible, only a real Google sign-in produces a usable token;
//   * the token's `aud` must be OUR OAuth client, so a token minted for some
//     other app cannot be replayed here;
//   * the email must already be on the room's roster, which the host built
//     from the Members tab.
//
// And nothing worth stealing is stored. A room holds investor codes and small
// integers — the stock names, prices and P/L never leave the shared screen.
// The cache contents of a live room look like:
//   { g:'odd-one-out', r:['HH','JC'], j:['HH'], q:3, a:{HH:2}, v:7,
//     host:'HH', hp:'<host pass>', p:{HH:'<member pass>'}, s:{HH:1760000000000} }
//
// A room lives in the cache for ROOM_TTL_SECONDS from its LAST write, and
// joins, answers, rounds and pings are all writes. A room the cache evicts
// early, or one nobody has touched for two hours, is simply "no such room" —
// phones are told "This room is gone".

// Must match OAUTH_CLIENT_ID in docs/js/config.js. This is what stops a token
// minted for some other Google app being replayed against this endpoint, so
// leaving it blank disables the check — do not.
var OAUTH_CLIENT_ID = '872440185175-io8gmos8q04sq7jdt99ubeb16hbopv47.apps.googleusercontent.com';

var ROOM_TTL_SECONDS = 2 * 60 * 60;  // a party, not a tournament
// No O/0/I/1 — these get read aloud across a room.
var ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
var ROOM_CODE_LEN = 4;

function roomKey_(code) { return 'room:' + String(code).toUpperCase(); }

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function readRoom_(code) {
  var raw = CacheService.getScriptCache().get(roomKey_(code));
  return raw ? JSON.parse(raw) : null;
}

function writeRoom_(code, room) {
  CacheService.getScriptCache().put(roomKey_(code), JSON.stringify(room), ROOM_TTL_SECONDS);
}

// Resolve an access token to an email, or null. Google is the only thing that
// can produce a token that passes this, which is what makes an "anyone"
// deployment safe to write to.
function emailForToken_(token) {
  if (!token) return null;
  try {
    var res = UrlFetchApp.fetch(
      'https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(token),
      { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return null;
    var info = JSON.parse(res.getContentText());
    // Without the audience check, a token issued to ANY Google app would be
    // accepted here — that is the whole difference between "signed in" and
    // "signed in to this".
    if (OAUTH_CLIENT_ID && info.aud !== OAUTH_CLIENT_ID) return null;
    if (!info.email) return null;
    if (info.email_verified === 'false') return null;
    return String(info.email).toLowerCase();
  } catch (e) {
    return null;
  }
}

// Which investor code this email is, according to the Members tab. The room's
// roster is codes, so this is how a phone becomes a player.
function memberCodeForEmail_(email) {
  if (!email) return null;
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Members');
  if (!sh) return null;
  var rows = sh.getDataRange().getValues();
  if (!rows.length) return null;
  var head = rows[0].map(function (h) { return String(h).toLowerCase().trim(); });
  var iEmail = head.indexOf('email');
  var iCode = head.indexOf('investorcode');
  if (iCode < 0) iCode = head.indexOf('investor_code');
  if (iEmail < 0 || iCode < 0) return null;
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][iEmail]).toLowerCase().trim() === email) {
      return String(rows[i][iCode]).trim();
    }
  }
  return null;
}

// Stamp LastLogin on this email's row in the Members tab, overwriting the
// previous time. The column is found by header and added if it is missing.
// The email comes from a verified token, so a caller can only stamp their own
// row, and the time is ours, never the caller's.
var LAST_LOGIN_HEADER = 'LastLogin';

function recordLogin_(email) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (err) {
    return { ok: false, error: 'busy' };
  }
  try {
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Members');
    if (!sh) return { ok: false, error: 'no Members tab' };
    var rows = sh.getDataRange().getValues();
    var head = rows[0].map(function (h) { return String(h).toLowerCase().trim(); });
    var iEmail = head.indexOf('email');
    if (iEmail < 0) return { ok: false, error: 'no email column' };
    var row = 0;
    for (var i = 1; i < rows.length; i++) {
      if (String(rows[i][iEmail]).toLowerCase().trim() === email) { row = i + 1; break; }
    }
    if (!row) return { ok: false, error: 'not a member' };

    var col = head.indexOf(LAST_LOGIN_HEADER.toLowerCase()) + 1;
    if (!col) {
      col = head.length + 1;
      if (col > sh.getMaxColumns()) sh.insertColumnAfter(sh.getMaxColumns());
      sh.getRange(1, col).setValue(LAST_LOGIN_HEADER);
    }
    // Text in Oslo time: Sheets reads it as a date-time, and it shows Oslo
    // time whatever time zone the spreadsheet itself is set to.
    var stamp = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
    sh.getRange(row, col).setNumberFormat('yyyy-mm-dd hh:mm:ss').setValue(stamp);
    return { ok: true };
  } catch (err) {
    console.error('recordLogin_: ' + err);
    return { ok: false, error: 'could not record login' };
  } finally {
    lock.releaseLock();
  }
}

// A room pass: proof that this device already signed in as this member and
// joined this room. Answers carry it INSTEAD of a Google token.
//
// Why: the portal's OAuth token lives about an hour and there is no refresh
// token in an implicit flow, so a phone stops being able to answer partway
// through an evening — and loses it entirely if the browser evicts the tab.
// The pass is scoped to one room, expires with it, and grants exactly one
// thing: answering as that member, there. It unlocks no portal data.
// Built from a UUID, not Math.random: that stream also makes the room codes,
// which are public, and a pass must not be guessable from them.
function newPass_() {
  return Utilities.getUuid().replace(/-/g, '');
}

function nowMs_() { return Date.now(); }

// What this endpoint means by "the host's pass": issued only by `create`, to
// the member who proved a Google sign-in there, and never returned by anything
// else. It exists because the host's OAuth token also dies after about an hour,
// and a round that cannot be announced leaves every phone on the old question.
// It unlocks round, game and close in that one room — nothing else.
var HOST_ACTIONS_ = ['round', 'game', 'close', 'scores'];
var SCORES_MAX_ = 6000;   // characters of JSON kept for the evening's scoreboard

function newRoomCode_() {
  var cache = CacheService.getScriptCache();
  for (var attempt = 0; attempt < 12; attempt++) {
    var code = '';
    for (var i = 0; i < ROOM_CODE_LEN; i++) {
      code += ROOM_ALPHABET.charAt(Math.floor(Math.random() * ROOM_ALPHABET.length));
    }
    if (!cache.get(roomKey_(code))) return code;
  }
  return null;
}

function seenSeconds_(room) {
  var out = {}, now = nowMs_(), s = room.s || {};
  for (var c in s) out[c] = Math.max(0, Math.round((now - s[c]) / 1000));
  return out;
}

// The scoreboard is public on the open GET and phones draw it, so only a
// known shape is kept: at most 20 games of capped id/name text and whole
// numbers per player code. Anything else is dropped, never stored.
function cleanScores_(s) {
  if (!s || !Array.isArray(s.games)) return null;
  var out = [];
  for (var i = 0; i < s.games.length && out.length < 20; i++) {
    var g = s.games[i];
    if (!g || typeof g !== 'object' || !g.pts || typeof g.pts !== 'object') continue;
    var pts = {}, n = 0;
    for (var k in g.pts) {
      var v = g.pts[k];
      if (typeof v === 'number' && isFinite(v) && Math.floor(v) === v && Math.abs(v) <= 100000 && n < 12) {
        pts[String(k).slice(0, 8)] = v;
        n++;
      }
    }
    out.push({ id: String(g.id || '').slice(0, 40), name: String(g.name || '').slice(0, 40), pts: pts });
  }
  return { games: out };
}

// ── GET: the shared screen polling for answers ─────────────────────────────
// Read-only and unauthenticated: knowing a 4-character code gets you a list of
// initials and integers, which is why this does not need a token.
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (!p.code) return jsonOut_({ ok: false, error: 'no code' });
  var room = readRoom_(p.code);
  if (!room) return jsonOut_({ ok: false, error: 'no such room' });
  return jsonOut_({
    ok: true,
    gameId: room.g,
    closed: !!room.closed,
    roster: room.r,
    joined: room.j || [],
    roundId: room.q,
    answers: room.a || {},
    rev: room.v || 0,
    // Whole seconds since each phone last pinged, so the shared screen can show
    // who is connected. Deliberately not part of `rev`: a ping is not a change.
    seen: seenSeconds_(room),
    // What the phone should put on its buttons. A number means "1..n"; an
    // array means use these labels. Game vocabulary only — never a security
    // name or a figure, which is why this endpoint needs no token.
    prompt: room.prompt || '',
    choices: room.choices || 0,
    // The evening's points, as the host last sent them. Initials and integers
    // only, like everything else here. null until the first point is scored.
    scores: room.sc ? JSON.parse(room.sc) : null,
  });
  // NOTE: room.p (the passes) is deliberately absent from this response.
  // GET is unauthenticated, so anything returned here is public.
}

// ── POST: create / join / answer / round ───────────────────────────────────
function doPost(e) {
  var body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return jsonOut_({ ok: false, error: 'bad json' });
  }

  // A phone answering presents its room pass instead of a Google token. The
  // pass was issued at join, which DID require a verified Google sign-in, so
  // membership is still proven — just not re-proven on every tap. Everything
  // else (creating a room, joining) still demands a token; switching game and
  // closing take the host pass instead (below) and never a member pass.
  //
  // A ping is the phone saying "still here" and takes a pass only. Round, game
  // and close take the host pass issued by `create` (never a member pass), so
  // the host keeps running the room after their own token has expired.
  var member = null;
  var hostPassed = HOST_ACTIONS_.indexOf(body.action) >= 0 && !!body.hostPass;
  if (body.action === 'ping' && !body.pass) {
    return jsonOut_({ ok: false, error: 'bad pass' });
  } else if ((body.action === 'answer' || body.action === 'ping') && body.pass) {
    var passRoom = readRoom_(body.code);
    if (!passRoom) return jsonOut_({ ok: false, error: 'no such room' });
    var holders = passRoom.p || {};
    for (var code in holders) {
      if (holders[code] === body.pass) { member = code; break; }
    }
    if (!member) return jsonOut_({ ok: false, error: 'bad pass' });
  } else if (hostPassed) {
    var hostRoom = readRoom_(body.code);
    if (!hostRoom) return jsonOut_({ ok: false, error: 'no such room' });
    if (!hostRoom.hp || hostRoom.hp !== body.hostPass) return jsonOut_({ ok: false, error: 'bad pass' });
    member = hostRoom.host;
  } else {
    var email = emailForToken_(body.token);
    if (!email) return jsonOut_({ ok: false, error: 'not signed in' });
    member = memberCodeForEmail_(email);
    if (!member) return jsonOut_({ ok: false, error: 'not a member' });
    // Not a room action, and only reachable with a verified Google token.
    if (body.action === 'login') return jsonOut_(recordLogin_(email));
  }

  if (body.action === 'create') {
    var code = newRoomCode_();
    if (!code) return jsonOut_({ ok: false, error: 'no free code' });
    var hostPass = newPass_();
    writeRoom_(code, {
      g: String(body.gameId || ''),
      r: (body.roster || []).map(String),
      j: [], q: 0, a: {}, v: 1, host: member, hp: hostPass,
    });
    return jsonOut_({ ok: true, code: code, member: member, hostPass: hostPass });
  }

  if (!body.code) return jsonOut_({ ok: false, error: 'no code' });

  // Everything below mutates a room, and answers genuinely do arrive at the
  // same moment, so serialise them.
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (err) {
    return jsonOut_({ ok: false, error: 'busy' });
  }
  try {
    var room = readRoom_(body.code);
    if (!room) return jsonOut_({ ok: false, error: 'no such room' });
    if (room.r.indexOf(member) < 0) return jsonOut_({ ok: false, error: 'not in this room' });

    if (body.action === 'join') {
      room.j = room.j || [];
      if (room.j.indexOf(member) < 0) room.j.push(member);
      room.p = room.p || {};
      // One pass per member, reused if they rejoin from the same or another
      // device — rejoining must not lock out the phone already playing.
      if (!room.p[member]) room.p[member] = newPass_();
      room.s = room.s || {};
      room.s[member] = nowMs_();
      room.v = (room.v || 0) + 1;
      writeRoom_(body.code, room);
      return jsonOut_({
        ok: true, member: member, pass: room.p[member],
        roundId: room.q, gameId: room.g, closed: !!room.closed,
      });
    }

    // Once the host has stopped, nothing more can be played into this room.
    // Joining still works so a phone that arrives late is told the game ended
    // rather than that the code is wrong, and closing stays idempotent.
    if (room.closed && ['answer', 'game', 'round', 'scores'].indexOf(body.action) >= 0) {
      return jsonOut_({ ok: false, error: 'room closed' });
    }

    // Presence only: no rev bump, so the screen does not redraw for a ping.
    if (body.action === 'ping') {
      room.s = room.s || {};
      room.s[member] = nowMs_();
      writeRoom_(body.code, room);
      return jsonOut_({ ok: true, closed: !!room.closed });
    }

    if (body.action === 'answer') {
      // An answer for a round that has moved on is dropped rather than
      // applied to the current one — a slow phone must not answer a question
      // it never saw.
      if (Number(body.roundId) !== Number(room.q)) {
        return jsonOut_({ ok: false, error: 'stale round', roundId: room.q });
      }
      room.a = room.a || {};
      room.a[member] = body.value;
      room.v = (room.v || 0) + 1;
      writeRoom_(body.code, room);
      return jsonOut_({ ok: true, member: member });
    }

    // Switching games keeps the room, the code and everyone in it — only the
    // question changes. Answers are cleared so nobody carries a call from the
    // previous game into this one.
    if (body.action === 'game') {
      if (room.host && room.host !== member) {
        return jsonOut_({ ok: false, error: 'not the host' });
      }
      room.g = String(body.gameId || '');
      room.q = 0;
      room.a = {};
      room.prompt = '';
      room.choices = 0;
      room.v = (room.v || 0) + 1;
      writeRoom_(body.code, room);
      return jsonOut_({ ok: true, gameId: room.g });
    }

    // Closing tells the phones the game is over. The room is marked rather
    // than deleted, so a phone gets "the host ended this" instead of the
    // "no such room" it would get from a mistyped code.
    if (body.action === 'close') {
      if (room.host && room.host !== member) {
        return jsonOut_({ ok: false, error: 'not the host' });
      }
      room.closed = true;
      room.v = (room.v || 0) + 1;
      writeRoom_(body.code, room);
      return jsonOut_({ ok: true });
    }

    // The host's running scoreboard, so a phone can show the same totals. The
    // newest snapshot replaces the last; it is stored as capped JSON text.
    if (body.action === 'scores') {
      if (room.host && room.host !== member) {
        return jsonOut_({ ok: false, error: 'not the host' });
      }
      var text = JSON.stringify(body.scores || null);
      if (text.length > SCORES_MAX_) return jsonOut_({ ok: false, error: 'scores too big' });
      var clean = cleanScores_(body.scores);
      if (!clean) return jsonOut_({ ok: false, error: 'bad scores' });
      room.sc = JSON.stringify(clean);
      // No rev bump: phones read scores on every poll, and the host screen
      // that sent them has them already. Like a ping, this is not a redraw.
      writeRoom_(body.code, room);
      return jsonOut_({ ok: true });
    }

    if (body.action === 'round') {
      if (room.host && room.host !== member) {
        return jsonOut_({ ok: false, error: 'not the host' });
      }
      // Rounds only move forward. The host retries a round whose reply was lost,
      // and a late retry of an old one must not wipe answers or roll phones back.
      if ((Number(body.roundId) || 0) <= room.q) return jsonOut_({ ok: true, roundId: room.q });
      room.q = Number(body.roundId) || 0;
      room.a = {};
      room.prompt = String(body.prompt || '');
      // Either a count or a list of labels; stored as given.
      room.choices = Array.isArray(body.choices) ? body.choices.map(String) : (Number(body.choices) || 0);
      room.v = (room.v || 0) + 1;
      writeRoom_(body.code, room);
      return jsonOut_({ ok: true, roundId: room.q });
    }

    return jsonOut_({ ok: false, error: 'unknown action' });
  } finally {
    lock.releaseLock();
  }
}
