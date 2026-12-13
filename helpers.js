'use strict';
// Shared helpers for the Phase 0 integration tests: loads the REAL index.html (served from a simulated GitHub Pages
// project path) in jsdom with a mocked Binance feed. Run with: npm run test:integration
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM, ResourceLoader, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const BASE = 'https://someuser.github.io/ai-trader-pro-9/';   // GitHub Pages *project* site (sub-path!)
const INTERVAL = 300000;
const openWindows = new Set();
const closeAll = () => { for (const w of [...openWindows]) { openWindows.delete(w); try { w.close(); } catch (e) { /* ignore */ } } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---- deterministic uptrend that yields 11/11 BUY: +1.0 / -0.5 alternating, up-volume > down-volume
function makeRows(lastOpen, count = 250, forming = true) {
  const rows = []; let price = 80;
  for (let i = count - 1; i >= 0; i--) {
    const open = lastOpen - i * INTERVAL, idx = count - 1 - i;
    const o = price, c = o + (idx % 2 === 0 ? 1.0 : -0.5); price = c;
    rows.push([open, String(o), String(Math.max(o, c) + 0.1), String(Math.min(o, c) - 0.1), String(c), c >= o ? '20' : '10', open + INTERVAL - 1]);
  }
  if (forming) { const last = rows[rows.length - 1]; last[4] = '1.23'; last[1] = '1.23'; }   // sentinel: a leaked forming candle would wreck every signal
  return rows;
}

class Loader extends ResourceLoader {
  constructor(opts) { super(); this.opts = opts || {}; this.requested = []; }
  fetch(url) {
    this.requested.push(url);
    if (!url.startsWith(BASE)) return Promise.reject(new Error('blocked ' + url));
    const rel = url.slice(BASE.length).split('?')[0];
    if (this.opts.hideCore && rel === 'src/core.js') return Promise.reject(new Error('404 ' + rel));
    const f = path.join(ROOT, rel);
    return fs.existsSync(f) ? Promise.resolve(fs.readFileSync(f)) : Promise.reject(new Error('404 ' + rel));
  }
}

// opts: storage {k:v}, search, serverShift (ms), feed: 'ok'|'down'|'429', rows (fn), hideCore
async function boot(opts = {}) {
  const calls = [], errors = [];
  const state = { shift: opts.serverShift || 0, feed: opts.feed || 'ok', timeoutHang: false };
  const nowAligned = () => Math.floor((Date.now() + state.shift) / INTERVAL) * INTERVAL;
  const vc = new VirtualConsole(); vc.on('jsdomError', e => errors.push(String(e.message || e)));
  const loader = new Loader(opts);
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const d = new JSDOM(html, {
    url: BASE + 'index.html' + (opts.search || ''), runScripts: 'dangerously', resources: loader, pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(window) {
      for (const [k, v] of Object.entries(opts.storage || {})) window.localStorage.setItem(k, v);
      window.fetch = (url, init) => {
        const u = new URL(url); calls.push({ url: String(url), method: (init && init.method) || 'GET', path: u.pathname });
        if (state.timeoutHang) return new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
        const json = (body, status = 200, headers = {}) => Promise.resolve({ ok: status >= 200 && status < 300, status, headers: { get: h => headers[h] || null }, json: async () => body });
        if (state.feed === 'down') return json({ msg: 'down' }, 500);
        if (state.feed === '429') return json({ msg: 'rate' }, 429, { 'Retry-After': '30' });
        if (u.pathname.endsWith('/time')) return json({ serverTime: Date.now() + state.shift });
        if (u.pathname.endsWith('/ticker/price')) return json({ symbol: u.searchParams.get('symbol'), price: '100' });
        if (u.pathname.endsWith('/klines')) return json((opts.rows || ((lo) => makeRows(lo)))(nowAligned(), u));
        return json({}, 404);
      };
    }
  });
  const w = d.window; openWindows.add(w);
  const api = {
    window: w, calls, errors, loader, state,
    ev: (code) => w.eval(code),
    el: (id) => w.document.getElementById(id),
    click: (id) => w.document.getElementById(id).click(),
    set: (id, v) => { w.document.getElementById(id).value = v; },
    waitFor: async (code, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (w.eval(code)) return true; } catch (e) { /* not ready */ } await sleep(25); } throw new Error('timeout waiting for: ' + code); },
    allLive: () => api.waitFor("SCAN_KEYS.every(k=>marketData[k]&&marketData[k].source==='BINANCE')"),
    storage: (k) => w.localStorage.getItem(k),
    nowAligned, close: () => { openWindows.delete(w); try { w.close(); } catch (e) { /* ignore */ } }
  };
  return api;
}
const wallet89 = (o) => JSON.stringify(Object.assign({ cash: 100, realized: 0, positions: {}, history: [], dailyKey: new Date().toLocaleDateString('en-CA'), tradesToday: 0 }, o));

// =====================================================================================

const dump = (w) => Object.fromEntries([...Array(w.localStorage.length).keys()].map(i => { const k = w.localStorage.key(i); return [k, w.localStorage.getItem(k)]; }));
const raw89 = () => wallet89({ cash: 77, realized: 2, positions: {}, history: [{ time: '12/1/2026, 10:00:00', ts: '2026-12-01T10:00:00Z', market: 'ETHUSDT', action: 'BUY', amount: 45, price: 100, pnl: 0 }], tradesToday: 1 });


const makeRowsDown = (lastOpen, count = 250) => {
  const rows = []; let price = 200;
  for (let i = count - 1; i >= 0; i--) {
    const open = lastOpen - i * INTERVAL, idx = count - 1 - i, o = price, c = o + (idx % 2 === 0 ? -1.0 : 0.5); price = c;
    rows.push([open, String(o), String(Math.max(o, c) + 0.1), String(Math.min(o, c) - 0.1), String(c), c >= o ? '10' : '20', open + INTERVAL - 1]);
  }
  return rows;
};

module.exports = { closeAll, fs, path, JSDOM, VirtualConsole, ROOT, BASE, INTERVAL, sleep, makeRows, makeRowsDown, boot, wallet89, dump, raw89 };
