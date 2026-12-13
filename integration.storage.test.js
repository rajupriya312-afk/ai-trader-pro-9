'use strict';
// Phase 0 integration tests: storage isolation, backups, validation, regression.
const test = require('node:test');
const assert = require('node:assert/strict');
const { closeAll, fs, path, JSDOM, VirtualConsole, ROOT, BASE, INTERVAL, sleep, makeRows, makeRowsDown, boot, wallet89, dump, raw89 } = require('./helpers');
test.after(closeAll);   // never leave a page (and its timers) running if a test fails

test('ISOLATION: existing 8.9 data is never used as the 9.0 wallet, never modified, and a read-only backup copy is made', async () => {
  const legacy = { aiTraderPhase4: raw89(), aiTraderPhase3: '{"old":1}', aiTraderPhase6Report: '{"r":1}', aiTraderPhase89Monitor: '{"m":1}' };
  const t = await boot({ storage: legacy }); await t.allLive(); await sleep(200);
  assert.equal(t.ev('cash'), 100, '9.0 must start with its own fresh wallet, not the 8.9 wallet');
  assert.equal(t.ev('history.length'), 0);
  assert.match(t.el('storageNotice').textContent, /Phase 8\.9 data was found.*untouched/);
  const b = JSON.parse(t.storage('aiTrader9_backup_pre9_0'));
  for (const k of ['aiTraderPhase4', 'aiTraderPhase3', 'aiTraderPhase89Monitor']) assert.equal(b.sources[k], legacy[k], 'backup of ' + k);
  assert.equal(b.sources.aiTraderPhase6Report, undefined, 'reports are not wallet data and are not copied');
  // exercise everything that writes: trade, auto mode, backtest report, report clear, reset
  t.window.confirm = () => true;
  t.set('asset', 'BTCUSDT'); t.set('stopPct', '1.5'); t.set('targetPct', '3'); t.set('amount', '10'); t.click('buy');
  t.click('autoMode'); await sleep(300);
  t.click('p6Run'); await t.waitFor("/^Completed/.test(document.getElementById('p6Status').textContent)", 15000);
  const after = dump(t.window);
  for (const [k, v] of Object.entries(legacy)) assert.equal(after[k], v, '8.9 key was modified: ' + k);
  assert.ok(after.aiTrader9_wallet, '9.0 wallet saved under its own key');
  assert.ok(after.aiTrader9_Phase6Report, '9.0 report saved under its own key');
  t.click('reset'); await sleep(100);
  const afterReset = dump(t.window);
  for (const [k, v] of Object.entries(legacy)) assert.equal(afterReset[k], v, '8.9 key changed by reset: ' + k);
  // the storage guard refuses any non-9.0 key at runtime
  assert.throws(() => t.ev("store.set('aiTraderPhase4','x')"), /Refusing to write non-9\.0/);
  assert.throws(() => t.ev("store.remove('aiTraderPhase4')"), /Refusing to remove non-9\.0/);
  assert.throws(() => t.ev("store.set('anything','x')"));
  assert.equal(dump(t.window).aiTraderPhase4, legacy.aiTraderPhase4);
  // every key 9.0 owns is namespaced; the only other keys are the untouched 8.9 ones
  for (const k of Object.keys(dump(t.window))) assert.ok(k.startsWith('aiTrader9_') || k in legacy, 'unexpected key ' + k);
  t.close();
});

test('ISOLATION: 8.9 and 9.0 pages on the SAME origin never see each other\'s wallet (both directions)', async () => {
  // 1) 9.0 runs and trades with an 8.9 wallet present in the same storage.
  const t9 = await boot({ storage: { aiTraderPhase4: raw89() } }); await t9.allLive();
  t9.set('asset', 'BTCUSDT'); t9.set('stopPct', '1.5'); t9.set('targetPct', '3'); t9.set('amount', '10'); t9.click('buy');
  assert.ok(t9.ev('positions.BTCUSDT')); const cash9 = t9.ev('cash'); const shared = dump(t9.window); t9.close();
  // 2) The ORIGINAL 8.9 page opens on that same storage: it must see ITS wallet (cash 77), not 9.0's.
  const old = fs.readFileSync(path.join(ROOT, 'tests/fixtures/index.8.9.html'), 'utf8');
  const d89 = new JSDOM(old, { url: BASE + 'index.html', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(w) { for (const [k, v] of Object.entries(shared)) w.localStorage.setItem(k, v); w.fetch = () => Promise.resolve({ ok: false, status: 500, json: async () => ({}) }); } });
  await sleep(400);
  assert.equal(d89.window.eval('cash'), 77); assert.equal(d89.window.eval('Object.keys(positions).length'), 0); assert.equal(d89.window.eval('history.length'), 1);
  // 3) 8.9 changes its own wallet; 9.0 must be unaffected on its next load.
  d89.window.localStorage.setItem('aiTraderPhase4', wallet89({ cash: 5 }));
  const shared2 = dump(d89.window); d89.window.close();
  assert.equal(shared2.aiTrader9_wallet, shared.aiTrader9_wallet, '8.9 touched the 9.0 wallet');
  const t9b = await boot({ storage: shared2 }); await sleep(300);
  assert.equal(t9b.ev('cash'), cash9, '9.0 wallet was affected by 8.9 changes');
  assert.ok(t9b.ev('positions.BTCUSDT'));
  assert.equal(dump(t9b.window).aiTraderPhase4, shared2.aiTraderPhase4);
  t9b.close();
});

test('storage: a 9.0 wallet with a missing take-profit is repaired (original kept in backup), not discarded', async () => {
  const raw = wallet89({ cash: 55, positions: { ETHUSDT: { side: 'LONG', qty: 0.45, entry: 100, cost: 45, opened: 1, stop: 98, target: null, source: 'MANUAL' } },
    history: [{ time: '12/1/2026, 10:00:00', ts: 'x', market: 'ETHUSDT', action: 'BUY', amount: 45, price: 100, pnl: 0 }], tradesToday: 1 });
  const t = await boot({ storage: { aiTrader9_wallet: raw } }); await sleep(300);
  assert.equal(t.ev('cash'), 55); assert.equal(t.ev('history.length'), 1);
  assert.ok(t.ev('positions.ETHUSDT.target') > 100);
  assert.match(t.el('storageNotice').textContent, /repairs/);
  t.close();
});

test('storage: corrupt / tampered wallets fall back to a fresh $100 wallet, keep a copy, and never crash', async () => {
  for (const bad of ['{not json', JSON.stringify({ cash: -5 }), JSON.stringify({ cash: 10, positions: { BTCUSDT: { side: 'LONG', qty: -1, entry: 1, cost: 1, stop: 0.5, target: 2 } } }), '"string"', 'null']) {
    const t = await boot({ storage: { aiTrader9_wallet: bad } }); await sleep(250);
    assert.equal(t.ev('cash'), 100, 'fresh wallet for: ' + bad); assert.equal(t.ev('Object.keys(positions).length'), 0);
    const inv = [...Array(t.window.localStorage.length).keys()].map(i => t.window.localStorage.key(i)).filter(k => k.startsWith('aiTrader9_invalid_'));
    assert.equal(inv.length, 1, 'invalid copy kept for: ' + bad); assert.equal(JSON.parse(t.storage(inv[0])).raw, bad);
    assert.ok(t.el('storageNotice').textContent.length > 10);
    assert.equal(t.errors.length, 0, t.errors.join('|'));
    t.close();
  }
});

test('storage/XSS: HTML in saved history is escaped or dropped; nothing executes', async () => {
  const evil = [{ time: '<img src=x onerror="window.__pwn=1">', ts: 'x', market: 'BTCUSDT', action: 'BUY', amount: 1, price: 1, pnl: 0 },
    { time: 'ok', ts: 'x', market: '<img src=x onerror="window.__pwn=2">', action: 'BUY', amount: 1, price: 1, pnl: 0 }];
  const t = await boot({ storage: { aiTrader9_wallet: wallet89({ history: evil }) } }); await sleep(400);
  assert.equal(t.window.document.querySelectorAll('#history img').length, 0);
  assert.equal(t.window.__pwn, undefined);
  assert.equal(t.ev('history.length'), 1);
  t.close();
});

// =====================================================================================

test('8.9 features still run: scanner table, 11 agent panels, Time Machine preview, Phase 6 backtest button', async () => {
  const t = await boot(); await t.allLive(); await sleep(200);
  assert.equal(t.window.document.querySelectorAll('#agents .agent').length, 11);
  assert.ok(t.window.document.querySelectorAll('#scannerRows tr').length >= 5);
  assert.match(t.el('scanStatus').textContent, /5 CRYPTO FEEDS LIVE/);
  t.set('asset', 'BTCUSDT'); await t.window.loadMarket('BTCUSDT'); t.click('backtest');
  assert.match(t.el('backtestMeta').textContent, /net result/);
  t.click('p6Run'); await t.waitFor("/^Completed/.test(document.getElementById('p6Status').textContent)", 15000);
  assert.match(t.el('p6Status').textContent, /Completed · 5\/5 markets/);
  assert.equal(t.errors.length, 0, t.errors.join('|'));
  t.close();
});

// =====================================================================================

test('KNOWN 8.9 LIMITATION (characterization): Risk Manager never votes SELL, so an 11/11 SELL consensus (auto exit) can never happen', async () => {
  const t = await boot({ rows: (lo) => makeRowsDown(lo) }); await t.allLive();
  const votes = () => t.ev("agentConsensus('BTCUSDT').votes");
  const vote = (n) => votes().find(v => v[0] === n)[1];
  assert.equal(votes().length, 11);
  // Flat account in a clear downtrend: Portfolio + Execution only vote SELL when a position exists; Risk Manager votes BUY (stop <= 3%).
  assert.equal(votes().filter(v => v[1] === 'SELL').length, 8);
  assert.equal(vote('Risk Manager'), 'BUY'); assert.equal(vote('Portfolio Manager'), 'WAIT'); assert.equal(vote('Execution & Alerts'), 'WAIT');
  // Best case: holding a position in the downtrend -> 10 SELL votes, Risk Manager still not SELL -> consensus still WAIT.
  t.set('asset', 'BTCUSDT'); t.set('stopPct', '1.5'); t.set('targetPct', '3'); t.set('amount', '10'); t.click('buy');
  assert.ok(t.ev('positions.BTCUSDT'));
  assert.equal(votes().filter(v => v[1] === 'SELL').length, 10);
  assert.equal(vote('Risk Manager'), 'BUY');
  assert.equal(t.ev("agentConsensus('BTCUSDT').signal"), 'WAIT', 'an 11/11 SELL consensus is unreachable');
  for (const stop of ['0.1', '1.5', '3', '3.1', '10', '20', '', 'abc']) { t.set('stopPct', stop); assert.notEqual(vote('Risk Manager'), 'SELL', 'stop=' + stop); }
  t.close();
});
