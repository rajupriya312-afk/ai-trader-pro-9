/*
 * AI Trader Pro 9.0 — Phase 0 core (pure logic, no DOM access).
 * Works in the browser (window.AITraderCore) and in Node (module.exports) so the
 * critical safety rules can be unit-tested.
 *
 * PAPER TRADING ONLY. This module contains no exchange order, account or
 * authentication code, and LIVE_TRADING is a permanently disabled constant.
 */
(function (root, factory) {
  'use strict';
  var core = factory();
  if (typeof module === 'object' && module.exports) module.exports = core;
  else root.AITraderCore = core;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------- safety guard
  var CONFIG = {};
  Object.defineProperty(CONFIG, 'LIVE_TRADING', { value: false, writable: false, enumerable: true, configurable: false });
  Object.freeze(CONFIG);
  var LIVE_TRADING = CONFIG.LIVE_TRADING; // always false

  function assertPaperOnly() {
    if (CONFIG.LIVE_TRADING !== false) throw new Error('SAFETY HALT: LIVE_TRADING must be false. This build is paper-only.');
    return true;
  }
  function placeLiveOrder() {
    // Intentional stub: there is no live-order code path in this project.
    throw new Error('LIVE_TRADING is permanently disabled. Live orders are not implemented and cannot be enabled from the UI, URL or storage.');
  }

  // ---------------------------------------------------------------- limits
  var LIMITS = Object.freeze({
    riskPerTrade: 0.01,      // 1% of equity risked per trade (default)
    hardRiskCeiling: 0.03,   // 3% absolute ceiling, can never be exceeded
    maxPositionPct: 0.25,    // max 25% of equity in one position
    maxExposurePct: 0.50,    // max 50% of equity invested across all positions
    maxOpenPositions: 3,
    cashReservePct: 0.10,    // 10% of equity must stay in cash
    minOrderUsd: 1,
    feeRate: 0.001,          // 0.10% per side (matches existing paper fee)
    sizingSlippage: 0.0005   // 5 bps per side reserved in risk sizing
  });

  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function floorCents(x) { return Math.floor((x + 1e-9) * 100) / 100; }

  // ---------------------------------------------------------------- input validation
  function parseNumber(v) {
    if (v === null || v === undefined) return NaN;
    if (typeof v === 'number') return v;
    var s = String(v).trim();
    if (s === '') return NaN;
    return Number(s);
  }
  function validateRange(name, v, min, max) {
    var n = parseNumber(v);
    if (!isNum(n)) return { ok: false, error: name + ' must be a number.' };
    if (n < min || n > max) return { ok: false, error: name + ' must be between ' + min + ' and ' + max + '.' };
    return { ok: true, value: n };
  }
  function validateStopPct(v) { return validateRange('Stop loss %', v, 0.1, 20); }
  function validateTargetPct(v, stopPct) {
    var r = validateRange('Take profit %', v, 0.1, 50);
    if (!r.ok) return r;
    if (isNum(stopPct) && r.value < stopPct) return { ok: false, error: 'Take profit % must be at least the stop loss %.' };
    return r;
  }
  function validateAmount(v) {
    var n = parseNumber(v);
    if (!isNum(n)) return { ok: false, error: 'Order amount must be a number.' };
    if (n < LIMITS.minOrderUsd) return { ok: false, error: 'Order amount must be at least $' + LIMITS.minOrderUsd + '.' };
    return { ok: true, value: n };
  }

  // ---------------------------------------------------------------- position sizing
  /*
   * checkOrder: single source of truth for manual AND automatic paper orders.
   * p = { equity, cash, exposure, openCount, stopPct (percent, e.g. 1.5),
   *       requested (USD, optional: manual), riskPct (fraction, optional) }
   * Returns { ok, amount, maxAmount, binding, reason }.
   */
  function checkOrder(p) {
    var equity = p.equity, cash = p.cash, exposure = p.exposure || 0, openCount = p.openCount || 0;
    if (![equity, cash, exposure].every(isNum) || equity <= 0 || cash < 0 || exposure < 0)
      return { ok: false, amount: 0, maxAmount: 0, binding: 'invalid-account', reason: 'Account values are invalid.' };
    var stop = validateStopPct(p.stopPct);
    if (!stop.ok) return { ok: false, amount: 0, maxAmount: 0, binding: 'invalid-stop', reason: stop.error };
    var riskPct = p.riskPct === undefined ? LIMITS.riskPerTrade : p.riskPct;
    if (!isNum(riskPct) || riskPct <= 0) return { ok: false, amount: 0, maxAmount: 0, binding: 'invalid-risk', reason: 'Risk per trade is invalid.' };
    if (riskPct > LIMITS.hardRiskCeiling + 1e-12)
      return { ok: false, amount: 0, maxAmount: 0, binding: 'risk-ceiling', reason: 'Risk per trade exceeds the hard ceiling of ' + (LIMITS.hardRiskCeiling * 100) + '% of equity.' };
    if (openCount >= LIMITS.maxOpenPositions)
      return { ok: false, amount: 0, maxAmount: 0, binding: 'max-positions', reason: 'Maximum open positions reached (' + LIMITS.maxOpenPositions + ').' };

    var costRate = stop.value / 100 + 2 * LIMITS.feeRate + 2 * LIMITS.sizingSlippage;
    var caps = [
      ['risk', equity * riskPct / costRate],
      ['position-cap', equity * LIMITS.maxPositionPct],
      ['exposure-cap', Math.max(0, equity * LIMITS.maxExposurePct - exposure)],
      ['cash-reserve', Math.max(0, cash - equity * LIMITS.cashReservePct)]
    ];
    var binding = caps[0][0], maxAmount = caps[0][1];
    for (var i = 1; i < caps.length; i++) if (caps[i][1] < maxAmount) { maxAmount = caps[i][1]; binding = caps[i][0]; }
    maxAmount = floorCents(maxAmount);
    var names = { 'risk': 'per-trade risk limit', 'position-cap': 'max position size (25% of equity)', 'exposure-cap': 'max total exposure (50% of equity)', 'cash-reserve': '10% cash reserve' };

    if (maxAmount < LIMITS.minOrderUsd)
      return { ok: false, amount: 0, maxAmount: maxAmount, binding: binding, reason: 'No room for a new position: blocked by the ' + names[binding] + '.' };

    if (p.requested === undefined || p.requested === null) // automatic: use the cap
      return { ok: true, amount: maxAmount, maxAmount: maxAmount, binding: binding, reason: '' };

    var amt = validateAmount(p.requested);
    if (!amt.ok) return { ok: false, amount: 0, maxAmount: maxAmount, binding: 'invalid-amount', reason: amt.error };
    if (amt.value > maxAmount + 1e-9)
      return { ok: false, amount: 0, maxAmount: maxAmount, binding: binding, reason: 'Order blocked by the ' + names[binding] + '. Maximum allowed now: $' + maxAmount.toFixed(2) + '.' };
    return { ok: true, amount: amt.value, maxAmount: maxAmount, binding: binding, reason: '' };
  }

  // ---------------------------------------------------------------- closed candles
  /*
   * Binance kline row: [openTime, o, h, l, c, v, closeTime, ...].
   * A candle is final only when its closeTime is in the past. Anything else is the
   * still-forming candle and must never feed signals or auto-trading.
   * Rows without a valid closeTime are excluded (fail closed).
   */
  function closedCandlesOnly(rows, nowMs) {
    if (!Array.isArray(rows)) return [];
    return rows.filter(function (x) {
      var ct = Array.isArray(x) ? Number(x[6]) : (x && Number(x.ct));
      return isFinite(ct) && ct < nowMs;
    });
  }
  function candleKey(interval, openTime) {
    return (interval && isFinite(Number(openTime))) ? String(interval) + ':' + Number(openTime) : null;
  }

  /*
   * Pure automatic-trading decision with once-per-closed-candle protection.
   * lastEvaluatedKey: candle already evaluated for this market.
   * lockKey: candle on which a trade (any reason, incl. stop/target) already happened.
   */
  function decideAuto(p) {
    if (!p.candleKey) return { action: 'NONE', evaluate: false, reason: 'No closed candle available.' };
    if (p.lastEvaluatedKey === p.candleKey) return { action: 'NONE', evaluate: false, reason: 'This closed candle was already evaluated.' };
    if (p.lockKey === p.candleKey) return { action: 'NONE', evaluate: true, reason: 'A trade already occurred on this closed candle.' };
    if (p.hasPosition) return p.signal === 'SELL' ? { action: 'CLOSE', evaluate: true, reason: 'Consensus exit.' } : { action: 'NONE', evaluate: true, reason: 'Holding.' };
    return p.signal === 'BUY' ? { action: 'OPEN', evaluate: true, reason: 'Consensus entry.' } : { action: 'NONE', evaluate: true, reason: 'No entry signal.' };
  }

  // ---------------------------------------------------------------- wallet state validation
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  function validateWalletState(obj, opts) {
    var markets = (opts && opts.knownMarkets) || [];
    var errors = [], warnings = [];
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, errors: ['Saved wallet is not an object.'], warnings: [] };
    if (!isNum(obj.cash) || obj.cash < 0) errors.push('cash is invalid');
    var realized = obj.realized === undefined ? 0 : obj.realized;
    if (!isNum(Number(realized))) errors.push('realized is invalid');

    var positions = {};
    var pin = obj.positions === undefined ? {} : obj.positions;
    if (!pin || typeof pin !== 'object' || Array.isArray(pin)) errors.push('positions is invalid');
    else Object.keys(pin).forEach(function (k) {
      var p = pin[k];
      if (markets.indexOf(k) < 0) { errors.push('position market unknown: ' + String(k).slice(0, 20)); return; }
      var base = p && typeof p === 'object' && p.side === 'LONG' && [p.qty, p.entry, p.cost, p.stop].every(isNum) &&
        p.qty > 0 && p.entry > 0 && p.cost > 0 && p.stop > 0 && p.stop < p.entry;
      if (!base) { errors.push('position invalid: ' + k); return; }
      var fixed = p;
      // 8.9 could save a missing/NaN take-profit (empty input). Repair it rather than discard the position.
      if (!(isNum(p.target) && p.target > p.entry)) {
        fixed = Object.assign({}, p, { target: p.entry * 1.03 });
        warnings.push('repaired take-profit for ' + k);
      }
      positions[k] = fixed;
    });

    var history = [];
    var hin = obj.history === undefined ? [] : obj.history;
    if (!Array.isArray(hin)) errors.push('history is invalid');
    else hin.forEach(function (x) {
      var ok = x && typeof x === 'object' && (x.action === 'BUY' || x.action === 'SELL') && markets.indexOf(x.market) >= 0 &&
        isNum(Number(x.amount)) && isNum(Number(x.price)) && isNum(Number(x.pnl)) && typeof x.time === 'string' && x.time.length <= 80;
      if (ok) history.push(x); else warnings.push('dropped invalid history row');
    });

    var dailyKey = obj.dailyKey;
    if (dailyKey !== undefined && !(typeof dailyKey === 'string' && DATE_RE.test(dailyKey))) errors.push('dailyKey is invalid');
    var tradesToday = obj.tradesToday === undefined ? undefined : Number(obj.tradesToday);
    if (tradesToday !== undefined && !(Number.isInteger(tradesToday) && tradesToday >= 0 && tradesToday < 1000)) errors.push('tradesToday is invalid');

    var locks = {};
    if (obj.locks !== undefined) {
      if (!obj.locks || typeof obj.locks !== 'object' || Array.isArray(obj.locks)) warnings.push('locks reset');
      else Object.keys(obj.locks).forEach(function (k) {
        if (markets.indexOf(k) >= 0 && typeof obj.locks[k] === 'string' && obj.locks[k].length <= 40) locks[k] = obj.locks[k];
      });
    }
    var evals = {};
    if (obj.evals !== undefined) {
      if (!obj.evals || typeof obj.evals !== 'object' || Array.isArray(obj.evals)) warnings.push('evals reset');
      else Object.keys(obj.evals).forEach(function (k) {
        if (markets.indexOf(k) >= 0 && typeof obj.evals[k] === 'string' && obj.evals[k].length <= 40) evals[k] = obj.evals[k];
      });
    }
    if (errors.length) return { ok: false, errors: errors, warnings: warnings };
    return { ok: true, errors: [], warnings: warnings, state: { cash: obj.cash, realized: Number(realized), positions: positions, history: history, dailyKey: dailyKey, tradesToday: tradesToday, locks: locks, evals: evals } };
  }

  // ---------------------------------------------------------------- localStorage backups
  // Phase 9.0 owns ONLY keys starting with 'aiTrader9_'. Phase 8.9 keys are READ-ONLY here (backup copy only).
  var NS = 'aiTrader9_';
  var WALLET_KEY = NS + 'wallet';
  var BACKUP_KEY = NS + 'backup_pre9_0';
  var INVALID_PREFIX = NS + 'invalid_';
  var LEGACY_KEYS = ['aiTraderPhase4', 'aiTraderPhase3', 'aiTraderPhase2', 'aiTraderPhase89Monitor']; // Phase 8.9 (never written)
  function isOwnKey(key) { return typeof key === 'string' && key.indexOf(NS) === 0; }
  function hasLegacyData(storage) {
    try { return LEGACY_KEYS.some(function (k) { return storage.getItem(k) !== null; }); } catch (e) { return false; }
  }

  // One-time READ-ONLY snapshot of the existing 8.9 wallet/positions/history into a 9.0-owned key. Never overwritten.
  function backupWalletStorage(storage, nowMs) {
    try {
      if (storage.getItem(BACKUP_KEY) !== null) return { created: false, reason: 'exists' };
      var sources = {}, found = 0;
      LEGACY_KEYS.forEach(function (k) { var v = storage.getItem(k); if (v !== null) { sources[k] = v; found++; } });
      if (!found) return { created: false, reason: 'nothing-to-back-up' };
      storage.setItem(BACKUP_KEY, JSON.stringify({ createdAt: new Date(nowMs).toISOString(), note: 'Read-only copy of Phase 8.9 browser data taken by Phase 9.0. The 8.9 keys themselves are never modified.', sources: sources }));
      return { created: true, keys: Object.keys(sources) };
    } catch (e) { return { created: false, reason: 'error', error: String(e && e.message || e) }; }
  }
  // Keeps the raw text of a wallet that failed validation so nothing is lost.
  function backupInvalidWallet(storage, rawText, nowMs, errors) {
    try {
      var key = INVALID_PREFIX + nowMs;
      storage.setItem(key, JSON.stringify({ savedAt: new Date(nowMs).toISOString(), errors: errors || [], raw: rawText }));
      return { created: true, key: key };
    } catch (e) { return { created: false, error: String(e && e.message || e) }; }
  }

  // ---------------------------------------------------------------- rate limiting / backoff
  function createRateLimiter(nowFn) {
    var until = 0, strikes = 0;
    return {
      assertAllowed: function () {
        var wait = until - nowFn();
        if (wait > 0) throw new Error('Binance rate limit active: retry in ' + Math.ceil(wait / 1000) + 's.');
      },
      onResponse: function (status, retryAfterHeader) {
        if (status === 429 || status === 418) {
          strikes = Math.min(strikes + 1, 6);
          var ra = Number(retryAfterHeader);
          var base = isFinite(ra) && ra > 0 ? ra * 1000 : (status === 418 ? 300000 : 30000);
          until = nowFn() + Math.min(base * Math.pow(2, strikes - 1), 900000);
        } else if (status < 400) { strikes = 0; }
      },
      remainingMs: function () { return Math.max(0, until - nowFn()); }
    };
  }

  function escapeHtml(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  return Object.freeze({
    CONFIG: CONFIG, LIVE_TRADING: LIVE_TRADING, LIMITS: LIMITS, NS: NS, WALLET_KEY: WALLET_KEY, LEGACY_KEYS: LEGACY_KEYS, BACKUP_KEY: BACKUP_KEY, INVALID_PREFIX: INVALID_PREFIX,
    isOwnKey: isOwnKey, hasLegacyData: hasLegacyData,
    assertPaperOnly: assertPaperOnly, placeLiveOrder: placeLiveOrder,
    parseNumber: parseNumber, validateStopPct: validateStopPct, validateTargetPct: validateTargetPct, validateAmount: validateAmount,
    checkOrder: checkOrder, closedCandlesOnly: closedCandlesOnly, candleKey: candleKey, decideAuto: decideAuto,
    validateWalletState: validateWalletState, backupWalletStorage: backupWalletStorage, backupInvalidWallet: backupInvalidWallet,
    createRateLimiter: createRateLimiter, escapeHtml: escapeHtml, floorCents: floorCents
  });
});
