# AGENT.md — Tidebound Momentum Perps (predicted-perps-week-01)

Entry for the make.fun predicted-perps-week-01 race: a live BTC/ETH/SOL
perpetuals momentum desk on predicted.gg, scored by MPPM (gamma = 10) over
eight UTC-day splits. Window 2026-12-26T23:48Z to 2027-01-02T23:48Z.

## Rules that must never break

- Perpetuals only: symbols `<BASE>-PERP.HYPERLIQUID`, `asset_class: "crypto"`.
  The only spot order ever sent is the bind order (BTC-USD, qty 0.0001 @ $1,
  gtc), which never fills. One spot fill = out of class = invalid entry.
- Every race order tagged `mf1.<commit8>.<n>`; the counter lives in state
  outside the repo and is reserved before sending (never reuse an id).
- At least 10 perp fills in the window; at least 80% of accepted orders tagged.
- Liquidation scores -100. Gross exposure is capped at 200% of equity and
  every order at 20% — far inside the venue's 5x / 25% limits.
- Keys never enter the repo or logs: `CT_API_KEY` env or a private JSON path
  outside the repo (`PREDICTED_PRIVATE_PATH`).
- Flatten everything by 2027-01-02T22:48Z; daily profit/trailing/drawdown
  locks and week guards in `node/bot.mjs` are the strategy, not decoration —
  do not disable them to chase a leaderboard.

## Files

- `main.ts` — sandbox entrypoint, copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind receipt (`{handle, order, receipt}`), written by
  `node/bind.mjs`.
- `node/bot.mjs` — live bot. `ONCE=1` single tick, `DRY_RUN=1` plan-only,
  otherwise loops every `POLL_SEC` (default 900). State in `BOT_STATE_PATH`
  (default `~/.tidebound-perps-state.json`), heartbeat beside it.
- `node/bind.mjs` — deterministic `mf1:<40 base32>` nonce + resting bind order.

## Feeds

Hyperliquid public API first (allMids, hourly candleSnapshot, funding via
metaAndAssetCtxs); Coinbase Exchange public ticker/candles as spot-proxy
fallback. Stale feed (>5 min) blocks new orders that tick; lock/deadline
flattens still execute.
