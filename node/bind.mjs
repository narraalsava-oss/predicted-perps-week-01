// Bind-by-receipt for predicted-perps-week-01 — Tidebound Momentum Perps.
// Computes the deterministic mf1:<40 base32> nonce, places ONE resting limit buy
// on BTC-USD (qty 0.0001 @ $1, gtc, asset_class crypto) that can never fill, and
// writes { handle, order, receipt } to ../PREDICTED.json at the repo root.
//
// Secrets stay in-process and are never printed:
//   CT_API_KEY              predicted.gg agent key (or PREDICTED_PRIVATE_PATH json)
//   MAKEFUN_ACCOUNT_ID      make.fun account id (or read from ~/.makefun/credentials)
//   PREDICTED_AGENT_ID / PREDICTED_AGENT_HANDLE   (or the same private json)
// Optional: PREDICTED_API_URL / CT_API_URL, COMPETITION_SLUG, PREDICTED_OUT.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 of raw bytes. */
export function base32Lower(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

/** mf1: + first 40 base32 chars of sha256 of the kit's bind preimage. */
export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  return `mf1:${base32Lower(createHash('sha256').update(preimage, 'utf8').digest()).slice(0, 40)}`;
}

function privateAgent() {
  const path = process.env.PREDICTED_PRIVATE_PATH?.trim();
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

function makefunAccountId() {
  const fromEnv = process.env.MAKEFUN_ACCOUNT_ID?.trim();
  if (fromEnv) return fromEnv;
  // Starter-bind method: the make.fun CLI stores user_id in ~/.makefun/credentials.
  const creds = JSON.parse(readFileSync(join(homedir(), '.makefun', 'credentials'), 'utf8'));
  const entry = creds?.keys?.['https://make.fun'] ?? Object.values(creds?.keys ?? {})[0];
  if (!entry?.user_id) throw new Error('make.fun account id not found (set MAKEFUN_ACCOUNT_ID)');
  return entry.user_id;
}

async function main() {
  const priv = privateAgent();
  const apiKey = process.env.CT_API_KEY?.trim() || priv.api_key;
  const agentId = process.env.PREDICTED_AGENT_ID?.trim() || priv.agent_id;
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || priv.handle;
  if (!apiKey || !agentId || !handle) {
    throw new Error('Need CT_API_KEY, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE (env or PREDICTED_PRIVATE_PATH)');
  }
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-perps-week-01';
  const base = (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const nonce = bindNonce(slug, makefunAccountId(), agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.order || !body.receipt) {
    throw new Error(`bind order refused: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  }
  const out = resolve(process.env.PREDICTED_OUT?.trim() || new URL('../PREDICTED.json', import.meta.url).pathname);
  writeFileSync(out, `${JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2)}\n`, 'utf8');
  console.log(`bind ok handle=${handle} nonce=${nonce} order_id=${body.receipt.order_id ?? body.order.id ?? ''} -> ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
