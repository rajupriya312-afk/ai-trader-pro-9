AI Trader Paper Trading Website (Prototype)

Files:
- ai_trader_paper_website.html: self-contained browser website.

How to use:
1. Open the HTML file in Chrome, Edge, or Firefox.
2. Choose BTC, BNB, ETH, SOL, XRP, or GOLD.
3. Use the $100 virtual wallet to place paper BUY and SELL orders.
4. View the 11 local agent panels, rule-based signal explanation, trade history, and sample Time Machine backtest.

Important limitations:
- Paper trading only. No real-money orders are possible.
- Crypto prices attempt to load from Binance's public ticker endpoint; if unavailable, a demo fallback is used.
- GOLD is a demo reference price, not a live gold feed.
- Signals are simple EMA/RSI rules, not independent autonomous AI agents.
- News sentiment and Gemini/LLM research are not connected.
- Backtest candles are generated sample data, not verified historical market data.
- This is a frontend prototype; production deployment needs a backend, real market-data providers, secure authentication, logging, and testing.
