'use strict';
// Phase 0 unit tests: zero dependencies. Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Core = require('../src/core.js');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MARKETS = ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT', 'GOLD', 'XAUUSD'];

// ------------------------------------------------------------------ LIVE_TRADING guard
test('LIVE_TRADING is false and cannot be changed', () => {
  assert.equal(Core.LIVE_TRADING, false);
  assert.equal(Core.CONFIG.LIVE_TRADING, false);
  assert.throws(() => { Core.CONFIG.LIVE_TRADING = true; }, TypeError);
  assert.throws(() => { Core.LIVE_TRADING = true; }, TypeError);
  assert.throws(() => Object.defineProperty(Core.CONFIG, 'LIVE_TRADING', { value: true }), TypeError);
  assert.throws(() => { Core.CONFIG.extra = 1; }, TypeError); // frozen
  assert.equal(Core.assertPaperOnly(), true);
});
test('placeLiveOrder always throws', () => {
  assert.throws(() => Core.placeLiveOrder(), /permanently disabled/);
  assert.throws(() => Core.placeLiveOrder({ symbol: 'BTCUSDT', side: 'BUY', qty: 1 }), /permanently disabled/);
});
test('source contains no live-trading code: no order/account endpoints, keys, signing', () => {
  const files = { 'index.html': read('index.html'), 'src/core.js': read('src/core.js') };
  const forbidden = [/\/api\/v3\/order/i, /\/sapi\//i, /\/fapi\//i, /\/dapi\//i, /X-MBX-APIKEY/i, /[?&]signature=/i, /hmac/i,
    /api[_-]?secret/i, /secret[_-]?key/i, /listenKey/i, /\/userDataStream/i, /\/api\/v3\/account/i, /withdraw/i, /method\s*:\s*['"](POST|PUT|DELETE)['"]/i];
  for (const [name, src] of Object.entries(files)) for (const re of forbidden) assert.ok(!re.test(src), name + ' matches forbidden pattern ' + re);
});
test('only public read-only Binance market-data endpoints are referenced', () => {
  const src = read('index.html') + read('src/core.js');
  const urls = src.match(/https?:\/\/[A-Za-z0-9._\-]+(\/[A-Za-z0-9._\-\/]*)?/g) || [];
  const bad = urls.filter(u => !/^https:\/\/api[12]?\.binance\.com\/api\/v3\/$/.test(u) && !/^https?:\/\/(www\.)?w3\.org/.test(u));
  assert.deepEqual(bad, [], 'unexpected URLs: ' + bad.join(', '));
  const paths = [...src.matchAll(/(?:base|host)\+'([a-zA-Z/]+)/g)].map(m => m[1]);
  for (const p of paths) assert.ok(['ticker/price', 'klines', 'time'].includes(p), 'unexpected endpoint ' + p);
  assert.ok(paths.length >= 3);
});
test('LIVE_TRADING cannot be read from URL, query string or storage', () => {
  const src = read('index.html') + read('src/core.js');
  assert.ok(!/(location|localStorage|sessionStorage|URLSearchParams)[^;\n]{0,80}LIVE_TRADING/.test(src));
  assert.ok(!/LIVE_TRADING[^;\n]{0,80}(location|localStorage|sessionStorage|URLSearchParams)/.test(src));
});

// ------------------------------------------------------------------ closed candles
const row = (open, closeTime) => [open, '1', '2', '0.5', '1.5', '10', closeTime];
test('closedCandlesOnly drops the forming candle and keeps closed ones', () => {
  const now = 1_000_000;
  const rows = [row(0, 299_999), row(300_000, 599_999), row(900_000, 1_199_999) /* forming */];
  const out = Core.closedCandlesOnly(rows, now);
  assert.equal(out.length, 2);
  assert.equal(out.at(-1)[0], 300_000);
});
test('closedCandlesOnly boundary: closeTime == now is not yet closed; closeTime < now is', () => {
  assert.equal(Core.closedCandlesOnly([row(0, 1000)], 1000).length, 0);
  assert.equal(Core.closedCandlesOnly([row(0, 999)], 1000).length, 1);
});
test('closedCandlesOnly fails closed on bad input', () => {
  assert.deepEqual(Core.closedCandlesOnly(null, 1), []);
  assert.deepEqual(Core.closedCandlesOnly({ a: 1 }, 1), []);
  assert.equal(Core.closedCandlesOnly([[0, '1', '1', '1', '1', '1'], row(0, 'abc'), row(0, NaN)], 1e12).length, 0);
});
test('closedCandlesOnly also accepts object candles with ct', () => {
  assert.equal(Core.closedCandlesOnly([{ ct: 5 }, { ct: 50 }], 10).length, 1);
});

// ------------------------------------------------------------------ position sizing / exposure
const acct = (o) => Object.assign({ equity: 100, cash: 100, exposure: 0, openCount: 0, stopPct: 1.5 }, o);
test('limits match the approved values', () => {
  const L = Core.LIMITS;
  assert.equal(L.riskPerTrade, 0.01); assert.equal(L.hardRiskCeiling, 0.03); assert.equal(L.maxPositionPct, 0.25);
  assert.equal(L.maxExposurePct, 0.5); assert.equal(L.maxOpenPositions, 3); assert.equal(L.cashReservePct, 0.1);
  assert.throws(() => { Core.LIMITS.maxPositionPct = 1; }, TypeError);
});
test('REGRESSION: old 3% risk / 1.5% stop case no longer allocates 100% of cash', () => {
  const r = Core.checkOrder(acct({ riskPct: 0.03 }));
  assert.ok(r.ok); assert.ok(r.amount <= 25, 'amount ' + r.amount); assert.equal(r.binding, 'position-cap');
  const auto = Core.checkOrder(acct());
  assert.ok(auto.ok); assert.equal(auto.amount, 25);
});
test('hard 3% ceiling cannot be exceeded', () => {
  const r = Core.checkOrder(acct({ riskPct: 0.0301 }));
  assert.equal(r.ok, false); assert.equal(r.binding, 'risk-ceiling');
  assert.equal(Core.checkOrder(acct({ riskPct: 0.03 })).ok, true);
  assert.equal(Core.checkOrder(acct({ riskPct: 0.5 })).ok, false);
});
test('per-trade 1% risk binds on wide stops (loss at stop <= 1% of equity incl. costs)', () => {
  for (const stop of [3, 5, 10, 20]) {
    const r = Core.checkOrder(acct({ stopPct: stop }));
    assert.ok(r.ok, 'stop ' + stop);
    const lossAtStop = r.amount * (stop / 100 + 2 * Core.LIMITS.feeRate + 2 * Core.LIMITS.sizingSlippage);
    assert.ok(lossAtStop <= 1.0 + 1e-6, `stop ${stop}: loss ${lossAtStop}`);
  }
  assert.equal(Core.checkOrder(acct({ stopPct: 20 })).binding, 'risk');
});
test('max 25% of equity per position (manual order above cap is blocked)', () => {
  const r = Core.checkOrder(acct({ requested: 26 }));
  assert.equal(r.ok, false); assert.match(r.reason, /Maximum allowed now: \$25\.00/);
  assert.equal(Core.checkOrder(acct({ requested: 25 })).ok, true);
  assert.equal(Core.checkOrder(acct({ equity: 1000, cash: 1000, requested: 250 })).ok, true);
  assert.equal(Core.checkOrder(acct({ equity: 1000, cash: 1000, requested: 251 })).ok, false);
});
test('max total exposure 50% of equity', () => {
  const r = Core.checkOrder(acct({ cash: 70, exposure: 30, openCount: 1 }));
  assert.ok(r.ok); assert.equal(r.amount, 20); assert.equal(r.binding, 'exposure-cap');
  assert.equal(Core.checkOrder(acct({ cash: 50, exposure: 50, openCount: 2 })).ok, false);
  assert.equal(Core.checkOrder(acct({ cash: 55, exposure: 45, openCount: 2, requested: 6 })).ok, false);
});
test('max 3 open positions', () => {
  const r = Core.checkOrder(acct({ cash: 80, exposure: 20, openCount: 3 }));
  assert.equal(r.ok, false); assert.equal(r.binding, 'max-positions');
  assert.equal(Core.checkOrder(acct({ cash: 80, exposure: 20, openCount: 2 })).ok, true);
});
test('10% cash reserve is never touched', () => {
  const r = Core.checkOrder(acct({ equity: 100, cash: 30, exposure: 20, openCount: 1 }));
  assert.ok(r.ok); assert.ok(r.amount <= 20 + 1e-9); // 30 - 10 reserve
  const small = Core.checkOrder(acct({ equity: 100, cash: 10.5, exposure: 0, openCount: 0 }));
  assert.equal(small.ok, false);
});
test('invalid account / stop / amount inputs are rejected, never sized', () => {
  for (const bad of [NaN, Infinity, -5, 0, '', 'abc', null, undefined]) {
    assert.equal(Core.checkOrder(acct({ equity: bad })).ok, false, 'equity ' + bad);
    assert.equal(Core.checkOrder(acct({ stopPct: bad })).ok, false, 'stop ' + bad);
  }
  for (const bad of [NaN, Infinity, -1, 0, 0.99, '', 'abc']) assert.equal(Core.checkOrder(acct({ requested: bad })).ok, false, 'amount ' + bad);
  assert.equal(Core.checkOrder(acct({ cash: -1 })).ok, false);
});
test('property: sizing never violates any limit over many random states', () => {
  let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  for (let i = 0; i < 5000; i++) {
    const equity = 10 + rnd() * 5000, exposure = rnd() * equity * 0.9, cash = Math.max(0, equity - exposure + (rnd() - 0.5) * 5);
    const openCount = Math.floor(rnd() * 4), stopPct = 0.1 + rnd() * 19.9;
    const r = Core.checkOrder({ equity, cash, exposure, openCount, stopPct });
    if (!r.ok) continue;
    assert.ok(openCount < 3);
    assert.ok(r.amount <= equity * 0.25 + 1e-6);
    assert.ok(exposure + r.amount <= equity * 0.5 + 1e-6);
    assert.ok(cash - r.amount >= equity * 0.1 - 1e-6);
    assert.ok(r.amount * (stopPct / 100 + 0.003) <= equity * 0.01 + 1e-6);
  }
});

// ------------------------------------------------------------------ input validation
test('stop / target / amount validators', () => {
  for (const bad of ['', ' ', 'abc', NaN, Infinity, -1, 0, 0.09, 20.1, null, undefined]) assert.equal(Core.validateStopPct(bad).ok, false, 'stop ' + bad);
  for (const good of [0.1, '1.5', 20]) assert.equal(Core.validateStopPct(good).ok, true);
  assert.equal(Core.validateTargetPct('', 1.5).ok, false);
  assert.equal(Core.validateTargetPct('NaN', 1.5).ok, false);
  assert.equal(Core.validateTargetPct(1, 1.5).ok, false);   // target below stop
  assert.equal(Core.validateTargetPct(3, 1.5).value, 3);
  assert.equal(Core.validateTargetPct(51, 1.5).ok, false);
  for (const bad of ['', 'x', NaN, 0, 0.5, -3, Infinity]) assert.equal(Core.validateAmount(bad).ok, false, 'amount ' + bad);
  assert.equal(Core.validateAmount('10').value, 10);
});
test('escapeHtml neutralises markup', () => {
  assert.equal(Core.escapeHtml('<img src=x onerror="a()">&\''), '&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;&#39;');
  assert.equal(Core.escapeHtml(undefined), '');
});

// ------------------------------------------------------------------ duplicate-trade protection
test('decideAuto: acts at most once per closed candle', () => {
  const key = '5m:1000';
  const base = { signal: 'BUY', hasPosition: false, candleKey: key, lastEvaluatedKey: undefined, lockKey: undefined };
  assert.equal(Core.decideAuto(base).action, 'OPEN');
  assert.equal(Core.decideAuto(Object.assign({}, base, { lastEvaluatedKey: key })).action, 'NONE');          // already evaluated
  assert.equal(Core.decideAuto(Object.assign({}, base, { lockKey: key })).action, 'NONE');                   // trade already happened (e.g. stop-out)
  assert.equal(Core.decideAuto(Object.assign({}, base, { lastEvaluatedKey: '5m:700', lockKey: '5m:700' })).action, 'OPEN'); // new candle
  assert.equal(Core.decideAuto(Object.assign({}, base, { candleKey: null })).action, 'NONE');
  assert.equal(Core.decideAuto(Object.assign({}, base, { signal: 'WAIT' })).action, 'NONE');
  assert.equal(Core.decideAuto(Object.assign({}, base, { hasPosition: true, signal: 'SELL' })).action, 'CLOSE');
  assert.equal(Core.decideAuto(Object.assign({}, base, { hasPosition: true, signal: 'BUY' })).action, 'NONE');
  assert.equal(Core.decideAuto(Object.assign({}, base, { hasPosition: true, signal: 'SELL', lockKey: key })).action, 'NONE'); // no exit on the entry candle
});
test('decideAuto: repeated scans of the same candle yield exactly one action', () => {
  let evaluated, lock, actions = 0;
  for (let scan = 0; scan < 20; scan++) {
    const d = Core.decideAuto({ signal: 'BUY', hasPosition: actions > 0, candleKey: '1h:42', lastEvaluatedKey: evaluated, lockKey: lock });
    if (d.evaluate) evaluated = '1h:42';
    if (d.action === 'OPEN') { actions++; lock = '1h:42'; }
  }
  assert.equal(actions, 1);
});
test('candleKey includes interval so timeframes never collide', () => {
  assert.notEqual(Core.candleKey('5m', 1000), Core.candleKey('1h', 1000));
  assert.equal(Core.candleKey('5m', 'x'), null);
});

// ------------------------------------------------------------------ wallet validation + backups
const fakeStorage = (init) => { const m = new Map(Object.entries(init || {})); return { m, getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; };
const goodWallet = () => ({ cash: 60, realized: 1.5, positions: { BTCUSDT: { side: 'LONG', qty: 0.001, entry: 100, cost: 40, stop: 98.5, target: 103, opened: 1, source: 'MANUAL' } }, history: [{ time: '1/1/2026', ts: 'x', market: 'BTCUSDT', action: 'BUY', amount: 40, price: 100, pnl: 0 }], dailyKey: '2026-12-13', tradesToday: 1 });
test('valid 8.9 wallet passes validation unchanged', () => {
  const v = Core.validateWalletState(goodWallet(), { knownMarkets: MARKETS });
  assert.ok(v.ok); assert.equal(v.state.cash, 60); assert.equal(v.state.history.length, 1); assert.deepEqual(v.state.locks, {}); assert.deepEqual(v.state.evals, {});
});
test('invalid wallets are rejected', () => {
  const mk = (f) => { const w = goodWallet(); f(w); return Core.validateWalletState(w, { knownMarkets: MARKETS }); };
  assert.equal(Core.validateWalletState(null, { knownMarkets: MARKETS }).ok, false);
  assert.equal(Core.validateWalletState([], { knownMarkets: MARKETS }).ok, false);
  assert.equal(mk(w => { w.cash = -1; }).ok, false);
  assert.equal(mk(w => { w.cash = 'abc'; }).ok, false);
  assert.equal(mk(w => { w.cash = null; }).ok, false);
  assert.equal(mk(w => { w.positions.EVILUSDT = w.positions.BTCUSDT; }).ok, false);
  assert.equal(mk(w => { w.positions.BTCUSDT.qty = -1; }).ok, false);
  assert.equal(mk(w => { w.positions.BTCUSDT.stop = null; }).ok, false);
  assert.equal(mk(w => { w.positions.BTCUSDT.side = 'SHORT'; }).ok, false);
  assert.equal(mk(w => { w.dailyKey = 'tomorrow'; }).ok, false);
  assert.equal(mk(w => { w.tradesToday = -2; }).ok, false);
  assert.equal(mk(w => { w.history = 'x'; }).ok, false);
});
test('invalid history rows are dropped with a warning; HTML in time stays a string', () => {
  const w = goodWallet(); w.history.push({ action: 'BUY', market: '<img>', amount: 1, price: 1, pnl: 0, time: 'x' }, { action: 'HACK', market: 'BTCUSDT' });
  const v = Core.validateWalletState(w, { knownMarkets: MARKETS });
  assert.ok(v.ok); assert.equal(v.state.history.length, 1); assert.equal(v.warnings.length, 2);
});
test('8.9 position with a saved NaN/null take-profit is repaired, not discarded', () => {
  const w = goodWallet(); w.positions.BTCUSDT.target = null;
  const v = Core.validateWalletState(w, { knownMarkets: MARKETS });
  assert.ok(v.ok); assert.ok(v.state.positions.BTCUSDT.target > 100); assert.match(v.warnings[0], /repaired take-profit/);
});
test('backup: existing wallet/positions/history copied byte-for-byte before validation; never overwritten', () => {
  const raw = JSON.stringify(goodWallet());
  const st = fakeStorage({ aiTraderPhase4: raw, aiTraderPhase3: '{"old":1}' });
  const r1 = Core.backupWalletStorage(st, 1700000000000);
  assert.ok(r1.created);
  const b = JSON.parse(st.getItem(Core.BACKUP_KEY));
  assert.equal(b.sources.aiTraderPhase4, raw); assert.equal(b.sources.aiTraderPhase3, '{"old":1}');
  st.setItem('aiTraderPhase4', '{"changed":true}');
  const r2 = Core.backupWalletStorage(st, 1800000000000);
  assert.equal(r2.created, false); assert.equal(JSON.parse(st.getItem(Core.BACKUP_KEY)).sources.aiTraderPhase4, raw);
});
test('backup: nothing to back up, and storage errors do not throw', () => {
  assert.equal(Core.backupWalletStorage(fakeStorage(), 1).created, false);
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } };
  assert.doesNotThrow(() => Core.backupWalletStorage(broken, 1));
  assert.equal(Core.backupWalletStorage(broken, 1).created, false);
  assert.doesNotThrow(() => Core.backupInvalidWallet(broken, 'x', 1, []));
});
test('invalid wallet raw text is preserved under its own key', () => {
  const st = fakeStorage(); const r = Core.backupInvalidWallet(st, '{bad json', 55, ['cash is invalid']);
  assert.ok(r.created); assert.equal(r.key, 'aiTrader9_invalid_55'); assert.equal(JSON.parse(st.getItem(r.key)).raw, '{bad json');
});

// ------------------------------------------------------------------ rate limiter
test('rate limiter: 429 blocks requests for Retry-After, backs off exponentially, resets on success', () => {
  let t = 0; const rl = Core.createRateLimiter(() => t);
  assert.doesNotThrow(() => rl.assertAllowed());
  rl.onResponse(429, '2');
  assert.throws(() => rl.assertAllowed(), /rate limit/i);
  t = 1999; assert.throws(() => rl.assertAllowed());
  t = 2001; assert.doesNotThrow(() => rl.assertAllowed());
  rl.onResponse(429, '2');                    // second strike doubles
  assert.ok(rl.remainingMs() >= 3999);
  t = 100000; rl.onResponse(200); rl.onResponse(429, '1');
  assert.ok(rl.remainingMs() <= 1000);        // reset after success
  rl.onResponse(418);                         // IP ban default is long
  assert.ok(rl.remainingMs() >= 300000);
});

// ------------------------------------------------------------------ preservation of 8.9 + deployment paths
const inline = (html) => { const m = html.match(/<script>\n([\s\S]*?)<\/script>/g); assert.equal(m.length, 1); return m[0]; };
test('the 11 agents are untouched: agentDefs and agentConsensus identical to 8.9', () => {
  const o = inline(read('tests/fixtures/index.8.9.html')), n = inline(read('index.html'));
  const cut = (s, a, b) => { const i = s.indexOf(a), j = s.indexOf(b, i); assert.ok(i >= 0 && j > i); return s.slice(i, j); };
  assert.equal(cut(n, 'const agentDefs=', "\n$('agents')"), cut(o, 'const agentDefs=', "\n$('agents')"));
  assert.equal(cut(n, 'function agentConsensus(k){', 'function renderConsensus'), cut(o, 'function agentConsensus(k){', 'function renderConsensus'));
  const names = [...n.matchAll(/\['[^'\]]{1,3}','(\d\d\. [^']+)'/g)].map(m => m[1]);
  assert.equal(names.length, 11);
});
test('every 8.9 function and every 8.9 element id still exists in 9.0', () => {
  const o = read('tests/fixtures/index.8.9.html'), n = read('index.html');
  const fns = (s) => new Set([...s.matchAll(/(?:async )?function ([A-Za-z0-9_$]+)\(/g)].map(m => m[1]));
  const ids = (s) => new Set([...s.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  for (const f of fns(o)) assert.ok(fns(n).has(f), 'missing function ' + f);
  for (const i of ids(o)) assert.ok(ids(n).has(i), 'missing id ' + i);
  const countPhases = (s) => (s.match(/id="phase\d+Panel"/g) || []).length;
  assert.equal(countPhases(n), countPhases(o));
});
test('GitHub Pages: every local reference is relative, exists, and has exact-case path', () => {
  const html = read('index.html');
  const refs = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map(m => m[1]).filter(u => !u.startsWith('#'));
  assert.ok(refs.includes('src/core.js'));
  for (const u of refs) {
    assert.ok(!/^(\/|[a-z]+:|\\|\.\.)/i.test(u), 'non-relative reference: ' + u);
    const full = path.join(ROOT, u);
    assert.ok(fs.existsSync(full), 'missing file: ' + u);
    const real = fs.readdirSync(path.dirname(full)); assert.ok(real.includes(path.basename(full)), 'case mismatch: ' + u);
  }
  assert.ok(!/["'(]\/(mnt|home|Users)\//.test(html) && !/[A-Z]:\\/.test(html), 'absolute filesystem path found');
  assert.ok(fs.existsSync(path.join(ROOT, 'index.html')));  // served at repo root
});
test('inline script and core parse as valid JavaScript', () => {
  const body = inline(read('index.html')).replace(/^<script>\n/, '').replace(/<\/script>$/, '');
  assert.doesNotThrow(() => new Function(body));
});

// ------------------------------------------------------------------ Phase 8.9 / 9.0 storage isolation
test('storage namespace: 9.0 owns only aiTrader9_* keys; 8.9 keys are not "own"', () => {
  assert.equal(Core.NS, 'aiTrader9_');
  for (const k of [Core.WALLET_KEY, Core.BACKUP_KEY, Core.INVALID_PREFIX + '1']) assert.ok(Core.isOwnKey(k), k);
  for (const k of ['aiTraderPhase4', 'aiTraderPhase3', 'aiTraderPhase2', 'aiTraderPhase89Monitor', 'aiTraderPhase6Report', 'x', '', null, undefined, 5]) assert.equal(Core.isOwnKey(k), false, String(k));
  assert.ok(Core.LEGACY_KEYS.every(k => !Core.isOwnKey(k)));
});
test('backup helpers only READ 8.9 keys and only WRITE 9.0-owned keys', () => {
  const writes = []; const m = new Map([['aiTraderPhase4', '{"cash":7}'], ['aiTraderPhase89Monitor', '{}']]);
  const st = { getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => { writes.push(k); m.set(k, v); }, removeItem: k => { writes.push('REMOVE:' + k); } };
  Core.backupWalletStorage(st, 1); Core.backupInvalidWallet(st, 'x', 2, []);
  assert.ok(writes.length === 2 && writes.every(Core.isOwnKey), writes.join(','));
  assert.equal(m.get('aiTraderPhase4'), '{"cash":7}');
  assert.equal(Core.hasLegacyData(st), true); assert.equal(Core.hasLegacyData({ getItem: () => null }), false);
});
test('source: no direct localStorage writes outside the guard, and no 8.9 key literal in index.html', () => {
  const html = read('index.html');
  const direct = html.match(/localStorage\s*\.\s*(setItem|removeItem|clear)\(/g) || [];
  assert.deepEqual(direct.map(s => s.replace(/\s/g, '')), ['localStorage.setItem(', 'localStorage.removeItem('], 'only the guard itself may call localStorage write methods');   // both live inside const store={...}
  assert.ok(/const store=\{set\(k,v\)\{if\(!Core\.isOwnKey\(k\)\)throw/.test(html));
  assert.ok(!/localStorage\.clear\(|sessionStorage/.test(html));
  assert.ok(!/aiTraderPhase/.test(html), 'index.html must not reference any 8.9 storage key');
  const core = read('src/core.js'); const hits = core.split('\n').filter(l => /aiTraderPhase/.test(l));
  assert.equal(hits.length, 1); assert.ok(/LEGACY_KEYS/.test(hits[0]));
  const keys = [...html.matchAll(/store\.(?:set|remove)\('([^']+)'/g)].map(m => m[1]);
  assert.ok(keys.length >= 10); for (const k of keys) assert.ok(k.startsWith('aiTrader9_'), k);
});
