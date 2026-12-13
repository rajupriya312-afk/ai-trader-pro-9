# ai-trader-intelligence
AI Powered 11 Agents Trading Platform

## AI Trader Pro 9.0 — Phase 0 (safety foundation)

**Paper trading only.** `LIVE_TRADING` is a frozen constant (`false`). There is no exchange order, account,
API-key or signing code in this project, and nothing in the UI, URL or browser storage can enable it.
The page only makes read-only `GET` requests to Binance's public market-data endpoints
(`/api/v3/time`, `/api/v3/ticker/price`, `/api/v3/klines`).

Phase 0 changes the safety foundation only. The 11 agents, all 8.9 panels and every backtest phase (5 to 8.9) are unchanged.
No Order Book, Liquidity, Order Block, BOS or CHOCH features exist yet (those are later phases).

### What Phase 0 adds
- **Closed-candle signals only.** The still-forming candle is dropped before any signal, auto-trade or backtest uses it.
- **Strict sizing and exposure limits** for manual and automatic paper orders: 1% risk per trade (3% hard ceiling),
  max 25% of equity per position, 50% total exposure, 3 open positions, 10% cash reserve.
- **One decision per closed candle** per market (persisted, so a reload cannot repeat it), plus a lock after any trade on that candle.
- **Input validation and safe errors:** stop/target/amount are validated, saved data is schema-checked, request timeouts and 429/418 backoff,
  no silent `catch`, error text is escaped before it is rendered.
- **Separate storage for 9.0.** Phase 9.0 only writes keys starting with `aiTrader9_`. Phase 8.9 browser data is never read as a wallet and never modified; a read-only backup copy is saved once.
- **Safer data handling when the feed is down:** demo prices are never used for stops/targets; manual close is refused without a verified live price.

### Run locally
Open `index.html` in a browser, or serve the folder (`npx serve .`). `src/core.js` must sit next to `index.html`;
if it fails to load the app shows an error and does not trade.

### Deploy on GitHub Pages
All local paths are relative (`src/core.js`), so it works at a project URL such as `https://USER.github.io/REPO/`.
Publish the branch root. If 8.9 and 9.0 are hosted under the same `github.io` account they share one browser origin; 9.0's own `aiTrader9_*` keys keep their data separate.

### Tests
```
npm install            # only needed for the integration tests (installs jsdom)
npm test               # unit tests, no dependencies
npm run test:integration
npm run test:all
```

### Known limitations
See `CHANGELOG-PHASE0.md` ("Remaining limitations"). Highlights: automatic consensus exits can never trigger (8.9 Risk Manager never votes SELL),
paper fills have no slippage, older backtest phases keep their original rules.
