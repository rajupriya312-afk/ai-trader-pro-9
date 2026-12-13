# Phase 0 change report — AI Trader Pro 9.0 (safety foundation)

Scope: Phase 0 only. No Phase 1 work, no Order Book / Liquidity / Order Block / BOS / CHOCH features, no trading APIs, live trading disabled.

## Files
| File | Status | Purpose |
|---|---|---|
| `index.html` | changed | Targeted edits only; the 11 agents (`agentDefs`, `agentConsensus`) are byte-identical to 8.9 |
| `src/core.js` | new | Pure logic: LIVE_TRADING guard, limits, sizing, validators, closed-candle filter, once-per-candle decision, wallet validation, backups, rate limiter |
| `README.md` | changed | Phase 0 notes |
| `CHANGELOG-PHASE0.md` | new | This report |
| `package.json`, `package-lock.json`, `.gitignore` | new | `npm test` scripts; `jsdom` is a **dev-only** dependency for the integration tests |
| `tests/unit.test.js`, `tests/integration.{safety,trading,storage}.test.js`, `tests/helpers.js` | new | Test suites |
| `tests/fixtures/index.8.9.html` | new | Untouched copy of the original 8.9 page (used to prove the agents are unchanged and to reproduce an 8.9 bug) |
| `README_AI_Trader.txt` | **not touched** | Still names a non-existent file (see limitations) |

## Fixes
1. **Unfinished-candle signals.** Binance klines are filtered by close time against Binance **server time** (synced via `/api/v3/time`, so a wrong local clock cannot turn a forming candle into a closed one). Applied in `loadMarket`, `scanOne`, `p6Fetch` and `p82Fetch`. Fails closed on malformed rows.
2. **All-cash allocation.** Auto mode used `min(cash, risk/stop)`, which is 200% of equity at 3% risk / 1.5% stop, so it invested all cash. One shared `checkOrder()` now sizes manual and auto orders: 1% risk per trade including fees and slippage reserve (3% hard ceiling), 25% of equity per position, 50% total exposure, 3 open positions, 10% cash reserve. Manual orders above the cap are blocked with the maximum allowed amount.
3. **Duplicate trades on one closed candle.** Per market and timeframe: one evaluation per closed candle, and a lock set by every open/close (including stop-loss and take-profit) that stops automatic re-entry on that candle. Both markers are saved in the wallet, so a reload cannot repeat a decision.
4. **Validation and safe errors.** Stop 0.1–20%, take-profit 0.1–50% and at least the stop, amount at least $1; invalid input is rejected with a message and changes nothing (8.9 silently clamped, and an empty target produced a NaN target that never triggered). Saved wallet is schema-validated; invalid wallets are kept under `aiTrader9_invalid_<time>` and a fresh $100 wallet starts. A saved NaN take-profit is repaired, not discarded. 10 s request timeout, 429/418 backoff with Retry-After, 13 silent `catch(e){}` replaced by logging, error text escaped before `innerHTML`, history rows validated and escaped.
5. **LIVE_TRADING guard.** Frozen `false`; `placeLiveOrder()` always throws; app halts if the guard is ever not false; PAPER ONLY banner. Tests scan the source for order endpoints, signing, keys, non-GET requests and any URL/storage path to the flag.
6. **Fake-price bug found during testing (8.9).** With the feed down, 8.9 valued BTC at a hard-coded $68,000 demo price and closed an open position at it (reproduced against the original page). 9.0 ignores demo prices for stops/targets and refuses a manual close without a verified live price; while the feed is down open positions are valued at entry price.
7. **8.9 / 9.0 shared localStorage (found and fixed).** The first Phase 0 build read and wrote the same keys as 8.9 (`aiTraderPhase4`, every report key, the monitor key). 9.0 now uses only `aiTrader9_*` keys, never reads 8.9 data as a wallet, and a runtime guard (`store.set/remove`) throws on any other key. Existing 8.9 data (`aiTraderPhase4/3/2`, `aiTraderPhase89Monitor`) is copied once, read-only, to `aiTrader9_backup_pre9_0`. 9.0 starts with its own $100 wallet; **8.9 wallets are not imported** (decision for you, see below).

## Behaviour changes to be aware of
- Invalid stop/target/amount inputs are rejected instead of being silently clamped.
- Default manual $10 orders still work; the largest order on a $100 wallet is $25.
- Auto mode on a $100 wallet opens at most two $25 positions (50% exposure cap).
- Signals use the last **closed** candle, so they can differ from 8.9 by up to one candle.
- 9.0 begins with a fresh $100 wallet and its own reports; 8.9 data stays where it is.

## Test results (executed in this sandbox, Node v22.23.5, jsdom 24.1.3)
`npm run test:all`: **64 tests, 64 pass, 0 fail, 0 skipped, ~17 s.**
- Unit (`tests/unit.test.js`): 39 / 39 pass.
- Integration: safety 7 / 7, trading 11 / 11, storage 7 / 7 pass (25 / 25). These load the real `index.html` from a simulated GitHub Pages sub-path with a mocked Binance feed.

Regression checks (deliberately broken code in a scratch copy; each is detected by the tests): position cap, `LIVE_TRADING=true`, forming-candle leak in `loadMarket`, `scanOne` and `p6Fetch`, all-cash auto sizing, removed sizing checks, removed candle lock on a stop-out, 9.0 wallet key pointing at the 8.9 key, removed storage write guard.
Not mutation-checked: the lock set when a position is **opened** is redundant defence-in-depth (the evaluation marker already prevents a repeat), so removing it changes no observable behaviour.

## Original Phase 8.9 code
- The uploaded ZIP is unmodified (sha256 `925baae246052ad47db5fdf2884d4ed0071f32c0e280a4355187767d817bce9e`).
- `tests/fixtures/index.8.9.html` is byte-identical to the original `index.html` (sha256 `36e22f706ee50d21428405a131f7de73ea76769e74b1ead329f749bb4c947bd1`).
- Tests assert: `agentDefs` and `agentConsensus` identical to 8.9; every 8.9 function and element id still exists; the same number of phase panels.
- `index.html` itself is edited on the `upgrade-9.0` branch, as intended. Tag 8.9 on your main branch before merging (`git tag v8.9 <commit>`).

## Remaining limitations (not fixed in Phase 0)
1. **Auto consensus exit can never fire (8.9 behaviour, agents not changed).** Risk Manager votes BUY when stop ≤ 3%, otherwise WAIT, never SELL, and the consensus needs 11/11. Verified: with an open position in a downtrend the best case is 10 SELL votes. Positions therefore close only by stop-loss, take-profit or manually. Characterised by a test; fix belongs in the agent rework (Phase 4).
2. Risk Manager also votes BUY in a downtrend whenever the stop is ≤ 3%.
3. Paper fills have no spread or slippage (sizing reserves 5 bps per side).
4. Backtest phases 5 to 8.8 keep their own rules; RSI/ADX are not Wilder-smoothed; the legacy Time Machine quick backtest fills at the signal candle's close.
5. Several report saves are still unguarded against storage-quota errors in the 8.9 phase code (only wallet saves are guarded).
6. If the clock sync to Binance fails, the local clock is used.
7. Stops are checked every 5 s against the 30 s polled price; there is no intrabar data or WebSocket (Phase 1).
8. `README_AI_Trader.txt` is stale; 8.9 reports and the monitor are not migrated to 9.0 (they start empty).
9. The 9.0 wallet could be edited by the user in DevTools; it is validated on load, not tamper-proof.
10. Not tested in a real browser or on a live GitHub Pages deployment; tests use jsdom and a path-mapped loader.

## Decision for you
Do you want a one-time, explicit "import my 8.9 wallet" button in a later phase? Phase 0 deliberately does not merge 8.9 data into 9.0.

## Apply to the branch
```
git checkout upgrade-9.0
git apply phase0.patch      # or copy the files from the ZIP
npm install && npm run test:all
```
