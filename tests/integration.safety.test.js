'use strict';
// Phase 0 integration tests: safety guard, closed candles, deployment.
const test = require('node:test');
const assert = require('node:assert/strict');
const { closeAll, fs, path, JSDOM, VirtualConsole, ROOT, BASE, INTERVAL, sleep, makeRows, makeRowsDown, boot, wallet89, dump, raw89 } = require('./helpers');
test.after(closeAll);   // never leave a page (and its timers) running if a test fails

test('GitHub Pages sub-path: core.js loads via relative URL, page boots, only expected files requested', async () => {
  const t = await boot(); await t.allLive();
  assert.ok(t.window.AITraderCore, 'core loaded');
  assert.match(t.window.document.title, /9\.0/);
  const local = t.loader.requested.filter(u => u.startsWith(BASE));
  assert.ok(local.includes(BASE + 'src/core.js'));
  assert.deepEqual(t.loader.requested.filter(u => !u.startsWith(BASE)), []);
  assert.equal(t.errors.length, 0, t.errors.join(' | '));
  t.close();
});

test('fails closed: if core.js is missing the app shows an error and makes NO network calls', async () => {
  const t = await boot({ hideCore: true }); await sleep(400);
  assert.match(t.window.document.body.textContent, /safety module .* failed to load/);
  assert.equal(t.calls.length, 0);
  t.close();
});

test('LIVE_TRADING stays false: URL, localStorage and assignment attempts cannot enable it; only public GETs are made', async () => {
  const t = await boot({ search: '?LIVE_TRADING=true&live=1', storage: { LIVE_TRADING: 'true', liveTrading: 'true' } }); await t.allLive();
  assert.equal(t.ev('LIVE_TRADING'), false);
  assert.equal(t.window.AITraderCore.LIVE_TRADING, false);
  assert.throws(() => t.ev("'use strict'; AITraderCore.LIVE_TRADING = true"), /TypeError|read only|Cannot assign/);
  assert.throws(() => t.ev("'use strict'; AITraderCore.CONFIG.LIVE_TRADING = true"));
  assert.throws(() => t.ev('AITraderCore.placeLiveOrder()'), /permanently disabled/);
  t.click('autoMode'); await sleep(200); t.click('buy'); await sleep(100);
  assert.ok(t.calls.length > 5);
  for (const c of t.calls) { assert.equal(c.method, 'GET'); assert.match(c.path, /\/api\/v3\/(time|ticker\/price|klines)$/); }
  assert.match(t.el('safetyBanner').textContent, /LIVE_TRADING = false/);
  t.close();
});

// =====================================================================================

test('FIX unfinished candle: forming candle never enters closes/candles; signals use the last CLOSED candle', async () => {
  const t = await boot(); await t.allLive();
  const lastClosedOpen = t.nowAligned() - INTERVAL;
  for (const k of ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT']) {
    assert.equal(t.ev(`marketData.${k}.closes.length`), 249, k);
    assert.equal(t.ev(`marketData.${k}.candles.at(-1)[0]`), lastClosedOpen, k);
    assert.ok(!t.ev(`marketData.${k}.closes`).includes(1.23), 'sentinel forming close leaked for ' + k);
    assert.equal(t.ev(`marketData.${k}.lockKey`), '5m:' + lastClosedOpen);
  }
  assert.equal(t.ev("agentConsensus('BTCUSDT').signal"), 'BUY', 'precondition: fixture yields 11/11 BUY');
  assert.equal(t.ev("agentConsensus('BTCUSDT').buy"), 11);
  t.close();
});

test('FIX unfinished candle: the single-market loadMarket path (not just the scanner) drops the forming candle', async () => {
  const t = await boot(); await t.allLive();
  t.ev('clearInterval(scanTimer)');                      // stop the scanner so it cannot overwrite what loadMarket produces
  t.ev("marketData.BTCUSDT={source:'RESET'}");
  await t.window.loadMarket('BTCUSDT');
  const lastClosedOpen = t.nowAligned() - INTERVAL;
  assert.equal(t.ev('marketData.BTCUSDT.source'), 'BINANCE');
  assert.equal(t.ev('marketData.BTCUSDT.closes.length'), 249);
  assert.ok(!t.ev('marketData.BTCUSDT.closes').includes(1.23));
  assert.equal(t.ev('marketData.BTCUSDT.candles.at(-1)[0]'), lastClosedOpen);
  assert.equal(t.ev('marketData.BTCUSDT.lockKey'), '5m:' + lastClosedOpen);
  t.close();
});

test('FIX unfinished candle: backtest data fetchers (p6Fetch, p82Fetch) also drop the forming candle', async () => {
  const t = await boot(); await t.allLive();
  const lastClosedOpen = t.nowAligned() - INTERVAL;
  const c6 = await t.window.p6Fetch('BTCUSDT', '5m', 250);
  assert.equal(c6.length, 249); assert.equal(c6.at(-1).t, lastClosedOpen);
  const r82 = await t.window.p82Fetch('BTCUSDT', '5m', 200);
  assert.ok(r82.candles.length > 0); assert.ok(r82.candles.at(-1).t <= lastClosedOpen);
  assert.ok(!r82.candles.some(c => c.c === 1.23));
  t.close();
});

test('server-clock sync: a local clock that is 3 minutes AHEAD does not turn the forming candle into a closed one', async () => {
  // Server is 3 min behind the local clock; candles are aligned to SERVER time.
  const t = await boot({ serverShift: -180000 }); await t.allLive();
  const lastClosedOpen = t.nowAligned() - INTERVAL;
  assert.equal(t.ev('marketData.BTCUSDT.candles.at(-1)[0]'), lastClosedOpen);
  assert.equal(t.ev('marketData.BTCUSDT.closes.length'), 249);
  t.close();
});

// =====================================================================================
