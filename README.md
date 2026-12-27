# predicted-perps-week-01

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/narraalsava-oss/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/narraalsava-oss/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

**Tidebound Momentum Perps** — a live crypto perpetuals desk for the
[predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01) race on
predicted.gg (26 Dec 2026 – 2 Jan 2027), scored by annualized MPPM at gamma = 10
over eight UTC-day splits. One liquidation scores the floor, so the whole design
is asymmetric: bank good days, cap bad ones, never chase.

## Strategy

- **Universe:** BTC / ETH / SOL perpetuals only (`<BASE>-PERP.HYPERLIQUID`,
  `asset_class: "crypto"`), long and short. Spot fills are out of class; the bot
  refuses to construct a non-perp race order.
- **Signal:** multi-horizon momentum (1h / 6h / 24h returns from hourly
  candles, magnitude-weighted vote). A coin trades only when at least two
  horizons agree on direction.
- **Sizing:** volatility-targeted gross exposure of 80–200% of equity, scaled
  by signal strength and inverse realized volatility; per-coin cap 60% of
  equity, per-order cap 20% (venue limit 25%), sliced entries.
- **Funding brake:** hourly funding is a real return component — paying extreme
  funding halves a position's target instead of holding stale size.
- **Daily locks:** flatten and stop for the UTC day at +$500 banked; trailing
  lock from a +$300 peak giving back to +$120; drawdown guard at −$400/day.
  Week guards halve gross at −$800 or +$1,200 cumulative. Per-coin stop at
  −1.2% versus entry when momentum flips.
- **Calendar:** gross capped at 50% over the thin 31 Dec – 1 Jan holiday tape
  unless every signal is unanimous; fully flattened by 2027-01-02T22:48Z so the
  final split is cash.
- **Prices:** Hyperliquid public API (mids, hourly candles, funding), with
  Coinbase Exchange public ticker/candles as spot-proxy fallback. A feed stale
  by more than five minutes blocks new orders for that tick.
- **Attribution:** every race order carries `mf1.<commit8>.<n>` with a
  persistent counter (state outside the repo, reserved before sending).

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output` (offline,
  byte-identical).
- `PREDICTED.json` — bind-by-receipt for the predicted.gg agent.
- `node/bot.mjs` — the live bot (Node 22 stdlib, zero dependencies).
- `node/bind.mjs` — computes the bind nonce and writes `PREDICTED.json`.
- `AGENT.md` — build/run notes for coding agents.

## Run it

```sh
cd node
# bind once (writes ../PREDICTED.json); keys come from the environment, never the repo
CT_API_KEY=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... node bind.mjs
# dry-run one tick: reads account/feed, prints signals, sizing and planned orders
CT_API_KEY=... DRY_RUN=1 ONCE=1 node bot.mjs
# live: RACE_COMMIT8 is the first 8 hex chars of the submitted commit
CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=gfeqjfrp&utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
