// Tidebound Momentum Perps — live bot for predicted-perps-week-01.
// Node 22 stdlib only, zero dependencies. Runs on our own infra against
// https://api.predicted.gg; the make.fun sandbox never executes this file.
//
// Strategy (built for MPPM gamma=10 over 8 UTC-day splits, liquidation = -100):
//   * Universe: BTC/ETH/SOL perpetuals only (<BASE>-PERP.HYPERLIQUID,
//     asset_class "crypto"). Long AND short. A spot fill would be out of class,
//     so this bot refuses to even construct a non-perp race order.
//   * Signal: multi-horizon momentum — 1h / 6h / 24h returns from hourly
//     candles. A coin is only traded when at least two horizons agree on the
//     direction; strength is a magnitude-weighted vote, not a coin flip.
//   * Sizing: volatility-targeted gross exposure, 80-200% of equity scaled by
//     signal strength and inverse realized vol; per-coin cap 60% of equity,
//     per-order cap 20% (venue allows 25%), entries sliced so fills accrue.
//   * Funding brake: hourly funding is a real return component. Paying extreme
//     funding to hold a position halves its target; on the fallback feed (no
//     funding read) a 48h position-age limit does the same job.
//   * Daily locks (gamma=10 punishes a bad split ~as much as it rewards a good
//     one, so the day is banked, not chased): flatten + stop for the UTC day at
//     +$500 banked; trailing lock once the day peaks >= +$300 and gives back to
//     +$120; drawdown guard flatten + stop at -$400/day. Week guards halve
//     gross at cumulative <= -$800 or >= +$1,200. Per-coin stop at -1.2% versus
//     entry when momentum has flipped against the position.
//   * Calendar: gross capped at 50% over the thin 31 Dec - 1 Jan holiday tape
//     unless every coin's signal is unanimous; everything flattened by
//     2027-01-02T22:48Z so the final split is cash, no mark/liquidation tail.
//
// Prices: Hyperliquid public API first (allMids + hourly candleSnapshot +
// funding from metaAndAssetCtxs). If Hyperliquid is unreachable, Coinbase
// Exchange public ticker/candles serve as the spot proxy for the same coins.
// A stale feed (>5 min) means no new orders that tick; flatten/lock orders,
// which need no price, still go out.
//
// State (order counter, day locks, entry marks) lives OUTSIDE the repo in
// BOT_STATE_PATH (default ~/.tidebound-perps-state.json). The tag counter is
// reserved and persisted BEFORE each order is sent, so a crash can never reuse
// a client_order_id. Every race order is tagged mf1.<commit8>.<n>.
//
// Env: CT_API_KEY (or PREDICTED_PRIVATE_PATH json with api_key), RACE_COMMIT8
// (first 8 hex of the submitted commit; required live), PREDICTED_API_URL /
// CT_API_URL, ONCE=1 (single tick), DRY_RUN=1 (plan only, sends nothing),
// POLL_SEC (loop cadence, default 900), BOT_STATE_PATH.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const COINS = ['BTC', 'ETH', 'SOL'];
const symbolOf = (coin) => `${coin}-PERP.HYPERLIQUID`;
const FLATTEN_BY = Date.parse('2027-01-02T22:48:00Z');
const HOLIDAY_START = Date.parse('2026-12-31T00:00:00Z');
const HOLIDAY_END = Date.parse('2027-01-02T00:00:00Z');
const DAY_PROFIT_LOCK = 500;
const TRAIL_ARM = 300;
const TRAIL_FLOOR = 120;
const DAY_DD_GUARD = -400;
const WEEK_DD_HALVE = -800;
const WEEK_PROFIT_HALVE = 1200;
const COIN_STOP_PCT = 0.012;
const PER_COIN_CAP = 0.6;
const PER_ORDER_CAP = 0.2;
const REBALANCE_BAND = 0.03; // ignore deltas under 3% of equity
const STALE_MS = 5 * 60 * 1000;

const dryRun = process.env.DRY_RUN === '1';
const once = process.env.ONCE === '1' || dryRun;
const baseUrl = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
const statePath = process.env.BOT_STATE_PATH?.trim() || join(homedir(), '.tidebound-perps-state.json');
const heartbeatPath = join(dirname(statePath), '.tidebound-perps-heartbeat.json');

function loadApiKey() {
  const fromEnv = process.env.CT_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const path = process.env.PREDICTED_PRIVATE_PATH?.trim();
  if (path) {
    const priv = JSON.parse(readFileSync(path, 'utf8'));
    if (priv.api_key) return priv.api_key;
  }
  throw new Error('CT_API_KEY (or PREDICTED_PRIVATE_PATH) is required; it is never printed or committed');
}

function loadCommit8() {
  const raw = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (raw && /^[0-9a-f]{8}$/.test(raw)) return raw;
  if (dryRun) return '00000000'; // preview tags only; nothing is sent
  throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
}

// ---------- persistent state (outside the repo) ----------
function loadState() {
  const fresh = { counter: 0, dayKey: null, dayStartEquity: null, dayPeakPnl: 0, lockedDay: null, lockReason: null, weekStartEquity: null, entries: {}, ticks: 0 };
  if (!existsSync(statePath)) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(statePath, 'utf8')) };
  } catch {
    return fresh;
  }
}
function saveState(state) {
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}
function heartbeat(state, note) {
  writeFileSync(heartbeatPath, `${JSON.stringify({ at: new Date().toISOString(), ticks: state.ticks, counter: state.counter, note }, null, 2)}\n`);
}

// ---------- HTTP helpers ----------
async function fetchJson(url, init = {}, timeoutMs = 15000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json', ...(init.headers ?? {}) } });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 200) }; }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split('?')[0]}: ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}
const api = (key, path, init = {}) => fetchJson(`${baseUrl}${path}`, {
  ...init,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
});

// ---------- price feeds ----------
// Returns { source, fetchedAt, coins: Map coin -> { price, closes[], funding|null } }
// closes are hourly closes oldest..newest (last = current-ish).
async function hyperliquidFeed() {
  const now = Date.now();
  const post = (body, timeoutMs = 8000) => fetchJson('https://api.hyperliquid.xyz/info', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, timeoutMs);
  // Mids + candles in parallel (the endpoint is slow from some networks);
  // funding is best-effort — a slow metaAndAssetCtxs must not kill the feed,
  // the age brake covers positions when funding is unknown.
  const [mids, candleSets, metaCtx] = await Promise.all([
    post({ type: 'allMids' }),
    Promise.all(COINS.map((coin) => post({
      type: 'candleSnapshot',
      req: { coin, interval: '1h', startTime: now - 30 * 3600e3, endTime: now },
    }))),
    post({ type: 'metaAndAssetCtxs' }, 6000).catch(() => null),
  ]);
  const universe = metaCtx?.[0]?.universe ?? [];
  const ctxs = metaCtx?.[1] ?? [];
  const fundingOf = (coin) => {
    const i = universe.findIndex((u) => u.name === coin);
    const f = i >= 0 ? Number(ctxs[i]?.funding) : NaN;
    return Number.isFinite(f) ? f : null;
  };
  const coins = new Map();
  COINS.forEach((coin, i) => {
    const closes = (Array.isArray(candleSets[i]) ? candleSets[i] : []).map((c) => Number(c.c)).filter((v) => v > 0);
    const price = Number(mids?.[coin]);
    if (!(price > 0) || closes.length < 25) throw new Error(`hyperliquid thin data for ${coin}`);
    coins.set(coin, { price, closes, funding: fundingOf(coin) });
  });
  return { source: 'hyperliquid', fetchedAt: now, coins };
}

async function coinbaseFeed() {
  const coins = new Map();
  let oldestTicker = Infinity;
  for (const coin of COINS) {
    const [ticker, candles] = await Promise.all([
      fetchJson(`https://api.exchange.coinbase.com/products/${coin}-USD/ticker`),
      fetchJson(`https://api.exchange.coinbase.com/products/${coin}-USD/candles?granularity=3600`),
    ]);
    const price = Number(ticker.price);
    const at = Date.parse(ticker.time);
    if (Number.isFinite(at)) oldestTicker = Math.min(oldestTicker, at);
    // Coinbase candles: [time, low, high, open, close, volume], newest first.
    const closes = (Array.isArray(candles) ? candles : []).slice(0, 30).map((c) => Number(c[4])).filter((v) => v > 0).reverse();
    if (!(price > 0) || closes.length < 25) throw new Error(`coinbase thin data for ${coin}`);
    coins.set(coin, { price, closes, funding: null });
  }
  return { source: 'coinbase-spot-proxy', fetchedAt: Number.isFinite(oldestTicker) ? oldestTicker : Date.now(), coins };
}

async function loadFeed() {
  try {
    return await hyperliquidFeed();
  } catch (err) {
    console.warn(`hyperliquid feed failed (${err.message}); falling back to coinbase spot proxy`);
    return coinbaseFeed();
  }
}

// ---------- signal ----------
function coinSignal({ closes, price }) {
  const series = [...closes.slice(0, -1), price]; // last point = live price
  const at = (hoursAgo) => series[series.length - 1 - hoursAgo];
  const horizons = [1, 6, 24].map((h) => ({ h, ret: price / at(h) - 1 }));
  // Magnitude-aware vote: a 24h move counts less per unit than a 1h move,
  // because hourly noise scales with sqrt(time).
  const weights = { 1: 1.0, 6: 0.8, 24: 0.7 };
  let vote = 0;
  for (const { h, ret } of horizons) vote += weights[h] * Math.tanh(ret / (0.006 * Math.sqrt(h)));
  const score = vote / (weights[1] + weights[6] + weights[24]); // -1..1
  const direction = Math.sign(score);
  const agree = horizons.filter(({ ret }) => Math.sign(ret) === direction && ret !== 0).length;
  // Realized hourly vol over the last 24 closes, for inverse-vol sizing.
  const logrets = [];
  for (let i = series.length - 24; i < series.length; i += 1) logrets.push(Math.log(series[i] / series[i - 1]));
  const mean = logrets.reduce((a, b) => a + b, 0) / logrets.length;
  const vol = Math.sqrt(logrets.reduce((a, b) => a + (b - mean) ** 2, 0) / logrets.length) || 0.008;
  const tradable = direction !== 0 && agree >= 2 && Math.abs(score) >= 0.25;
  return { horizons, score, direction, agree, vol, tradable, strength: tradable ? Math.abs(score) : 0 };
}

// ---------- order plumbing ----------
function floorQty(qty, decimals = 6) {
  const scale = 10 ** decimals;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(decimals);
}

async function placeOrder(ctx, { coin, side, notionalUsd = null, qty = null, why }) {
  const symbol = symbolOf(coin);
  if (!/^[A-Z]+-PERP\.HYPERLIQUID$/.test(symbol)) throw new Error(`refusing non-perp race order: ${symbol}`);
  // Live: reserve the persistent counter before sending. Dry-run: preview
  // tags from a throwaway counter so a validation tick burns no real ids.
  let n;
  if (dryRun) {
    ctx.previewCounter = (ctx.previewCounter ?? ctx.state.counter) + 1;
    n = ctx.previewCounter;
  } else {
    ctx.state.counter += 1;
    n = ctx.state.counter;
    saveState(ctx.state);
  }
  const tag = `mf1.${ctx.commit8}.${n}`;
  const order = {
    client_order_id: tag,
    symbol,
    asset_class: 'crypto',
    side,
    type: 'market',
    time_in_force: 'gtc',
    ...(notionalUsd != null ? { notional: notionalUsd.toFixed(2) } : { qty }),
  };
  const sizeDesc = notionalUsd != null ? `$${notionalUsd.toFixed(2)}` : `qty ${qty}`;
  if (dryRun) {
    console.log(`  DRY ${side} ${sizeDesc} ${symbol} tag=${tag} (${why})`);
    ctx.planned.push({ side, symbol, sizeDesc, tag, why });
    return { dry: true };
  }
  const accepted = await api(ctx.key, '/v1/orders', { method: 'POST', body: JSON.stringify(order) });
  console.log(`  ${side} ${sizeDesc} ${symbol} tag=${tag} order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${accepted.order?.status ?? 'accepted'} (${why})`);
  ctx.sent += 1;
  return accepted;
}

/** Move one coin from current signed notional toward target, sliced at the per-order cap. */
async function moveToward(ctx, coin, currentNotional, targetNotional, price, why) {
  const capUsd = PER_ORDER_CAP * ctx.equity;
  let delta = targetNotional - currentNotional;
  let guard = 0;
  while (Math.abs(delta) > 1 && guard < 8) {
    guard += 1;
    const slice = Math.sign(delta) * Math.min(Math.abs(delta), capUsd);
    const reducing = currentNotional !== 0 && Math.sign(slice) !== Math.sign(currentNotional);
    if (reducing) {
      const qty = floorQty(Math.min(Math.abs(currentNotional), Math.abs(slice)) / price);
      if (!(Number(qty) > 0)) break;
      await placeOrder(ctx, { coin, side: slice > 0 ? 'buy' : 'sell', qty, why });
    } else {
      await placeOrder(ctx, { coin, side: slice > 0 ? 'buy' : 'sell', notionalUsd: Math.abs(slice), why });
    }
    currentNotional += slice;
    delta = targetNotional - currentNotional;
    if (dryRun) break; // one preview slice per coin is enough to prove sizing
  }
  return currentNotional;
}

// ---------- one tick ----------
async function tick(ctx) {
  const { state } = ctx;
  const now = new Date();
  state.ticks += 1;
  const [account, posList, feed] = await Promise.all([
    api(ctx.key, '/v1/account'),
    api(ctx.key, '/v1/positions'),
    loadFeed().catch((err) => ({ error: err.message })),
  ]);
  const equity = Number(account.equity ?? account.balance ?? 0);
  if (!(equity > 0)) throw new Error('account equity unavailable or non-positive');
  ctx.equity = equity;
  const positions = new Map((posList.items ?? posList.positions ?? []).map((p) => [String(p.symbol), p]));

  // Day / week bookkeeping (UTC splits are the scoring unit).
  const dayKey = now.toISOString().slice(0, 10);
  if (state.weekStartEquity == null) state.weekStartEquity = equity;
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    state.dayPeakPnl = 0;
    if (state.lockedDay !== dayKey) { state.lockedDay = null; state.lockReason = null; }
  }
  const dayPnl = equity - state.dayStartEquity;
  state.dayPeakPnl = Math.max(state.dayPeakPnl, dayPnl);
  const weekPnl = equity - state.weekStartEquity;

  let lockReason = state.lockedDay === dayKey ? state.lockReason : null;
  if (!lockReason && dayPnl >= DAY_PROFIT_LOCK) lockReason = `daily profit-lock +$${dayPnl.toFixed(2)} >= +$${DAY_PROFIT_LOCK}`;
  if (!lockReason && state.dayPeakPnl >= TRAIL_ARM && dayPnl <= TRAIL_FLOOR) {
    lockReason = `trailing lock peak +$${state.dayPeakPnl.toFixed(2)} gave back to +$${dayPnl.toFixed(2)}`;
  }
  if (!lockReason && dayPnl <= DAY_DD_GUARD) lockReason = `daily drawdown guard $${dayPnl.toFixed(2)} <= $${DAY_DD_GUARD}`;
  const flattening = now.getTime() >= FLATTEN_BY;
  if (lockReason) { state.lockedDay = dayKey; state.lockReason = lockReason; }

  const feedOk = !feed.error && Date.now() - feed.fetchedAt <= STALE_MS;
  console.log(`[${now.toISOString()}] tick #${state.ticks} equity=$${equity.toFixed(2)} dayPnl=$${dayPnl.toFixed(2)} peak=$${state.dayPeakPnl.toFixed(2)} weekPnl=$${weekPnl.toFixed(2)} feed=${feed.error ? `ERROR ${feed.error}` : `${feed.source} age=${Math.round((Date.now() - feed.fetchedAt) / 1000)}s`}${lockReason ? ` LOCK: ${lockReason}` : ''}${flattening ? ' FLATTEN-BY reached' : ''}${dryRun ? ' DRY_RUN' : ''}`);

  // Signals first (also printed when locked, so a dry run proves the math).
  const signals = new Map();
  if (!feed.error) {
    for (const coin of COINS) {
      const data = feed.coins.get(coin);
      const sig = coinSignal(data);
      signals.set(coin, { ...sig, price: data.price, funding: data.funding });
      const h = sig.horizons.map(({ h: hh, ret }) => `${hh}h ${(ret * 100).toFixed(2)}%`).join(' ');
      console.log(`  ${coin} $${data.price} ${h} score=${sig.score.toFixed(3)} agree=${sig.agree}/3 vol1h=${(sig.vol * 100).toFixed(2)}% funding=${data.funding == null ? 'n/a' : `${(data.funding * 100).toFixed(4)}%/h`} ${sig.tradable ? (sig.direction > 0 ? 'LONG' : 'SHORT') : 'no-trade'}`);
    }
  }

  // Gross budget: 80-200% by average strength, inverse-vol scaled, then guards.
  const tradable = COINS.filter((c) => signals.get(c)?.tradable);
  const avgStrength = tradable.length ? tradable.reduce((a, c) => a + signals.get(c).strength, 0) / tradable.length : 0;
  const avgVol = tradable.length ? tradable.reduce((a, c) => a + signals.get(c).vol, 0) / tradable.length : 0.008;
  const volScalar = Math.min(1.3, Math.max(0.5, 0.008 / avgVol));
  // 80% floor for a tradable book, up to 200% only on strong unanimous-ish
  // momentum in calm tape; a middling signal in quiet vol lands near 130-160%.
  let gross = Math.min(2.0, Math.max(0.8, (0.8 + 0.9 * avgStrength) * volScalar));
  const unanimous = tradable.length === COINS.length && COINS.every((c) => signals.get(c).agree === 3);
  const holiday = now.getTime() >= HOLIDAY_START && now.getTime() < HOLIDAY_END;
  if (holiday && !unanimous) gross = Math.min(gross, 0.5);
  if (weekPnl <= WEEK_DD_HALVE || weekPnl >= WEEK_PROFIT_HALVE) gross *= 0.5;
  if (lockReason || flattening || !feedOk) gross = 0;
  console.log(`  gross target=${(gross * 100).toFixed(0)}% (avgStrength=${avgStrength.toFixed(3)} volScalar=${volScalar.toFixed(2)} holiday=${holiday} unanimous=${unanimous} weekGuard=${weekPnl <= WEEK_DD_HALVE || weekPnl >= WEEK_PROFIT_HALVE})`);

  const totalStrength = tradable.reduce((a, c) => a + signals.get(c).strength, 0);
  for (const coin of COINS) {
    const symbol = symbolOf(coin);
    const pos = positions.get(symbol);
    const posQty = Number(pos?.qty ?? 0);
    const sig = signals.get(coin);
    const price = sig?.price ?? Number(pos?.mark_price ?? pos?.avg_price ?? 0);
    const currentNotional = price > 0 ? posQty * price : 0;

    let target = 0;
    let why = lockReason ? 'lock flatten' : flattening ? 'deadline flatten' : 'flat (no signal)';
    if (gross > 0 && sig?.tradable && totalStrength > 0) {
      const share = sig.strength / totalStrength;
      target = sig.direction * Math.min(PER_COIN_CAP, gross * share) * equity;
      why = `momentum ${sig.direction > 0 ? 'long' : 'short'} score=${sig.score.toFixed(2)}`;
      // Funding brake: never pay extreme hourly funding to hold size.
      const payingFunding = sig.funding != null && Math.sign(sig.funding) === sig.direction && Math.abs(sig.funding) > 0.0005;
      const entry = state.entries[coin];
      const stalePosition = sig.funding == null && entry && Date.now() - entry.at > 48 * 3600e3 && Math.sign(currentNotional) === sig.direction;
      if (payingFunding || stalePosition) {
        target *= 0.5;
        why += payingFunding ? ' funding-brake/2' : ' age-brake/2';
      }
    }
    // Per-coin stop: -1.2% versus entry with momentum flipped => out, this tick.
    const entry = state.entries[coin];
    if (posQty !== 0 && entry?.price > 0 && price > 0 && sig) {
      const move = (price / entry.price - 1) * Math.sign(posQty);
      if (move <= -COIN_STOP_PCT && sig.direction !== Math.sign(posQty)) {
        target = 0;
        why = `per-coin stop ${(move * 100).toFixed(2)}% vs entry, momentum flipped`;
      }
    }

    console.log(`  ${coin} pos qty=${posQty} notional=$${currentNotional.toFixed(2)} target=$${target.toFixed(2)} (${why})`);
    const mustMove = target === 0 && posQty !== 0;
    if (!mustMove && Math.abs(target - currentNotional) < REBALANCE_BAND * equity) continue;
    if (!(price > 0)) {
      // Flatten by qty needs no price; anything else waits for a live feed.
      if (mustMove) await placeOrder(ctx, { coin, side: posQty > 0 ? 'sell' : 'buy', qty: floorQty(Math.abs(posQty)), why });
      continue;
    }
    const reached = await moveToward(ctx, coin, currentNotional, target, price, why);
    if (!dryRun) {
      if (Math.abs(reached) > 1 && Math.sign(reached) !== Math.sign(currentNotional)) {
        state.entries[coin] = { price, at: Date.now(), direction: Math.sign(reached) };
      } else if (Math.abs(reached) <= 1) {
        delete state.entries[coin];
      } else if (!state.entries[coin]) {
        state.entries[coin] = { price, at: Date.now(), direction: Math.sign(reached) };
      }
    }
  }

  saveState(state);
  heartbeat(state, lockReason ?? (flattening ? 'flattened for deadline' : 'ok'));
  console.log(`[${new Date().toISOString()}] tick done sent=${ctx.sent} planned=${ctx.planned.length} counter=${state.counter}`);
}

async function main() {
  const ctx = { key: loadApiKey(), commit8: loadCommit8(), state: loadState(), sent: 0, planned: [], equity: 0 };
  console.log(`Tidebound Momentum Perps bot commit8=${ctx.commit8} dry=${dryRun} once=${once} state=${statePath}`);
  await tick(ctx);
  if (once) return;
  const pollSec = Math.max(60, Number(process.env.POLL_SEC ?? 900));
  for (;;) {
    await new Promise((r) => setTimeout(r, pollSec * 1000));
    ctx.sent = 0;
    ctx.planned = [];
    try {
      await tick(ctx);
    } catch (err) {
      console.error(`tick failed: ${err.message}`);
      heartbeat(ctx.state, `error: ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
