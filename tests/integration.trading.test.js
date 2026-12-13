'use strict';
// Phase 0 integration tests: sizing, exposure, duplicate-candle lock, validation, safe errors.
const test = require('node:test');
const assert = require('node:assert/strict');
const { closeAll, fs, path, JSDOM, VirtualConsole, ROOT, BASE, INTERVAL, sleep, makeRows, makeRowsDown, boot, wallet89, dump, raw89 } = require('./helpers');
test.after(closeAll);   // never leave a page (and its timers) running if a test fails

test('FIX allocation: auto mode never puts all cash in one trade; limits hold (<=25%/position, <=50% exposure, reserve)', async () => {
  const t = await boot(); await t.allLive();
  t.click('autoMode');
  await t.waitFor('Object.keys(positions).length>=1');
  await sleep(300);
  const pos = t.ev('positions'), cash = t.ev('cash');
  const costs = Object.values(pos).map(p => p.cost);
  assert.ok(costs.length >= 1 && costs.length <= 3, 'positions: ' + costs.length);
  for (const c of costs) assert.ok(c <= 25.0001, 'position cost ' + c);
  const total = costs.reduce((a, b) => a + b, 0);
  assert.ok(total <= 50.0001, 'total exposure ' + total);
  assert.ok(cash >= 10, 'cash reserve violated: ' + cash);
  assert.ok(cash > 0 && cash < 100);
  assert.equal(costs.length, 2, 'exactly two $25 positions fit under the 50% exposure cap');
  t.close();
});

test('FIX duplicate trades: repeated scans, mode toggles and a stop-out on the SAME closed candle never re-enter; a NEW closed candle may', async () => {
  const t = await boot(); await t.allLive();
  t.click('autoMode'); await t.waitFor('Object.keys(positions).length===2'); await sleep(200);
  const hist0 = t.ev('history.length'), keys0 = Object.keys(t.ev('positions')).sort();
  for (let i = 0; i < 4; i++) { await t.window.scanAllMarkets(); await t.window.loadMarket('BTCUSDT'); t.click('autoMode'); }
  assert.equal(t.ev('history.length'), hist0, 'repeat scans on same closed candle created extra trades');
  assert.deepEqual(Object.keys(t.ev('positions')).sort(), keys0);
  // stop-out on this candle, then more scans: still must not re-enter on the same candle
  const k = keys0[0]; t.window.closePosition(k, 'STOP LOSS');
  const hist1 = t.ev('history.length');
  for (let i = 0; i < 3; i++) { await t.window.scanAllMarkets(); }
  assert.equal(t.ev('history.length'), hist1, 'bot re-entered on the same closed candle after a stop-out');
  assert.ok(!t.ev('positions')[k]);
  // time advances: one more candle closes -> a new decision is allowed
  t.state.shift += INTERVAL; t.ev('serverSyncAt=0'); await t.window.ensureServerTime();
  await t.window.scanAllMarkets();
  assert.ok(t.ev('history.length') > hist1, 'new closed candle should allow a fresh decision');
  t.close();
});

test('FIX duplicate trades survive a page reload (locks are persisted)', async () => {
  const t1 = await boot(); await t1.allLive();
  t1.click('autoMode'); await t1.waitFor('Object.keys(positions).length===2'); await sleep(200);
  const k = Object.keys(t1.ev('positions'))[0]; t1.window.closePosition(k, 'STOP LOSS');
  const saved = t1.storage('aiTrader9_wallet'), hist = t1.ev('history.length'); const lastOpen = t1.nowAligned();
  t1.close();
  // Reload the page in the same candle: simulate by seeding storage and the identical candle clock.
  const t2 = await boot({ storage: { aiTrader9_wallet: saved } }); await t2.allLive();
  assert.ok(Object.keys(JSON.parse(saved).locks).length >= 1);
  t2.click('autoMode'); await sleep(500);
  assert.equal(t2.nowAligned(), lastOpen, 'test precondition: still the same 5m candle');
  assert.equal(t2.ev('history.length'), hist, 'duplicate/extra trade after reload on same candle');
  assert.ok(Object.keys(JSON.parse(saved).evals).length >= 1, 'evaluation markers persisted');
  t2.close();
});

// =====================================================================================

test('FIX validation (UI): invalid stop / target / amount are blocked with a message and change nothing', async () => {
  const t = await boot(); await t.allLive(); t.set('asset', 'BTCUSDT');
  const before = () => JSON.stringify([t.ev('cash'), t.ev('positions'), t.ev('history.length')]);
  const snap = before();
  for (const [stop, target, amount, re] of [['', '3', '10', /Stop loss/], ['abc', '3', '10', /Stop loss/], ['0', '3', '10', /Stop loss/], ['25', '30', '10', /Stop loss/],
    ['1.5', '', '10', /Take profit/], ['1.5', 'NaN', '10', /Take profit/], ['2', '1', '10', /at least the stop/], ['1.5', '3', '', /Order amount/], ['1.5', '3', '0.5', /at least \$1/], ['1.5', '3', '-5', /at least \$1/]]) {
    t.set('stopPct', stop); t.set('targetPct', target); t.set('amount', amount); t.click('buy');
    assert.match(t.el('tradeMessage').textContent, re, `inputs ${stop}/${target}/${amount}`);
    assert.equal(before(), snap);
  }
  t.close();
});

test('FIX sizing (UI): orders above the cap are blocked, a valid one opens with correct stop/target; wide stop shrinks the cap', async () => {
  const t = await boot(); await t.allLive(); t.set('asset', 'BTCUSDT'); t.set('stopPct', '1.5'); t.set('targetPct', '3');
  t.set('amount', '100'); t.click('buy');
  assert.match(t.el('tradeMessage').textContent, /Order blocked.*Maximum allowed now: \$25\.00/);
  assert.equal(Object.keys(t.ev('positions')).length, 0);
  t.set('stopPct', '20'); t.set('targetPct', '30'); t.set('amount', '10'); t.click('buy');
  assert.match(t.el('tradeMessage').textContent, /Order blocked.*per-trade risk limit/);
  t.set('stopPct', '1.5'); t.set('targetPct', '3'); t.set('amount', '10'); t.click('buy');
  const p = t.ev('positions.BTCUSDT'); assert.ok(p, t.el('tradeMessage').textContent);
  assert.equal(p.cost, 10); assert.ok(Math.abs(p.stop - 98.5) < 1e-9); assert.ok(Math.abs(p.target - 103) < 1e-9);
  t.set('amount', '10'); t.click('buy'); assert.match(t.el('tradeMessage').textContent, /already have an open position/);
  t.close();
});

test('max 3 open positions and exposure cap are enforced for manual orders too', async () => {
  const t = await boot(); await t.allLive(); t.set('stopPct', '1.5'); t.set('targetPct', '3'); t.set('amount', '20');
  for (const m of ['BTCUSDT', 'ETHUSDT']) { t.set('asset', m); t.click('buy'); }
  assert.equal(Object.keys(t.ev('positions')).length, 2);
  t.set('asset', 'BNBUSDT'); t.set('amount', '20'); t.click('buy');           // exposure would reach 60% > 50%
  assert.match(t.el('tradeMessage').textContent, /Order blocked.*(exposure|Maximum allowed)/);
  assert.equal(Object.keys(t.ev('positions')).length, 2);
  t.close();
});

// =====================================================================================

test('safe errors: feed DOWN never closes a position at the fake demo price (8.9 bug) and the app stays alive', async () => {
  const pos = { BTCUSDT: { side: 'LONG', qty: 0.4, entry: 100, cost: 40, opened: 1, stop: 98.5, target: 103, source: 'MANUAL' } };
  const t = await boot({ feed: 'down', storage: { aiTrader9_wallet: wallet89({ cash: 60, positions: pos, history: [{ time: 't', ts: 'x', market: 'BTCUSDT', action: 'BUY', amount: 40, price: 100, pnl: 0 }], tradesToday: 1 }) } });
  await sleep(700);
  assert.ok(t.ev('positions.BTCUSDT'), 'position was wrongly closed using the demo price');
  assert.equal(t.ev('history.length'), 1);
  t.window.closePosition('BTCUSDT', 'MANUAL');                              // manual close without a verified price is refused
  assert.ok(t.ev('positions.BTCUSDT')); assert.match(t.el('tradeMessage').textContent, /no verified live price/);
  assert.ok(Math.abs(t.ev('accountSnapshot().equity') - 100) < 1e-6, 'equity should value the open position at entry while feed is down');
  t.close();
});

test('REPRODUCTION: the original 8.9 page closes that same position at the fake demo price (proves the bug was real)', async () => {
  const pos = { BTCUSDT: { side: 'LONG', qty: 0.4, entry: 100, cost: 40, opened: 1, stop: 98.5, target: 103, source: 'MANUAL' } };
  const old = fs.readFileSync(path.join(ROOT, 'tests/fixtures/index.8.9.html'), 'utf8');
  const d = new JSDOM(old, { url: BASE + 'index.html', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(w) { w.localStorage.setItem('aiTraderPhase4', wallet89({ cash: 60, positions: pos, tradesToday: 1 })); w.fetch = () => Promise.resolve({ ok: false, status: 500, json: async () => ({}) }); } });
  await sleep(700);
  assert.equal(d.window.eval("Object.keys(positions).length"), 0, '8.9 should have closed the position on the demo price');
  assert.match(d.window.eval("history[0].action+':'+history[0].price"), /SELL:68000/);
  d.window.close();
});

test('safe errors: HTTP 429 sets a backoff and further requests are NOT sent during it', async () => {
  const t = await boot({ feed: '429' }); await sleep(600);
  const n = t.calls.length; assert.ok(n >= 1 && n < 12, 'calls before limit: ' + n);
  await t.window.scanAllMarkets(); await t.window.scanAllMarkets(); await t.window.loadMarket('BTCUSDT');
  assert.equal(t.calls.length, n, 'requests were sent while rate-limited');
  assert.ok(t.ev('rateLimiter.remainingMs()') > 20000);
  assert.ok(t.ev('window.__aiTraderErrors.length') >= 0);
  t.close();
});

test('safe errors: a hanging request times out instead of freezing the scanner', async () => {
  const t = await boot({ feed: 'ok' }); await t.allLive();
  t.ev('FETCH_TIMEOUT_MS=80'); t.state.timeoutHang = true;
  const t0 = Date.now(); await t.window.scanAllMarkets();
  assert.ok(Date.now() - t0 < 3000, 'scan hung');
  assert.equal(t.ev('scanBusy'), false);
  assert.match(t.ev("marketData.BTCUSDT.error||''"), /timed out/);
  t.close();
});

// =====================================================================================

test('FIX same-candle re-entry: a stop-out that happens BEFORE the scanner evaluates the new candle cannot re-enter on that candle', async () => {
  const t = await boot(); await t.allLive();
  t.click('autoMode'); await t.waitFor('Object.keys(positions).length===2'); await sleep(200);
  const k = Object.keys(t.ev('positions'))[0];
  t.ev('clearInterval(scanTimer)');                        // drive scans by hand from here on
  // Candle Y closes. Markets are refreshed (new lockKey) but NOT yet evaluated: this mimics the 5-second
  // stop check firing before the next 30-second scan has looked at the new candle.
  t.state.shift += INTERVAL; t.ev('serverSyncAt=0'); await t.window.ensureServerTime();
  for (const m of t.ev('SCAN_KEYS')) await t.window.scanOne(m);
  const yKey = '5m:' + (t.nowAligned() - INTERVAL);
  assert.equal(t.ev(`marketData.${k}.lockKey`), yKey, 'precondition: market now sits on candle Y');
  assert.notEqual(t.ev(`lastAutoCandle.${k}`), yKey, 'precondition: Y has not been evaluated yet');
  assert.equal(t.ev("agentConsensus('" + k + "').signal"), 'WAIT', 'precondition: holding => agents do not vote BUY (8.9 behaviour)');
  t.window.closePosition(k, 'STOP LOSS');                  // stop-out on candle Y
  assert.equal(t.ev(`locks.${k}`), yKey, 'stop-out must lock candle Y for this market');
  const buys = () => t.ev(`history.filter(x=>x.market==='${k}'&&x.action==='BUY').length`);
  const before = buys();
  for (let i = 0; i < 3; i++) await t.window.scanAllMarkets();   // consensus is now BUY (flat) and the candle is evaluated for the first time
  assert.equal(t.ev("agentConsensus('" + k + "').signal"), 'BUY', 'precondition: consensus is BUY, so only the lock can stop re-entry');
  assert.ok(!t.ev(`positions.${k}`), 're-entered the same market on the same closed candle after a stop-out');
  assert.equal(buys(), before);
  // The lock expires with the candle: the next closed candle may trade this market again (limits permitting).
  t.state.shift += INTERVAL; t.ev('serverSyncAt=0'); await t.window.ensureServerTime();
  for (const m of t.ev('SCAN_KEYS')) await t.window.scanOne(m);
  assert.notEqual(t.ev(`locks.${k}`), t.ev(`marketData.${k}.lockKey`), 'lock must not carry over to the next candle');
  t.close();
});

// =====================================================================================
