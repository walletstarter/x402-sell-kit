#!/usr/bin/env node
// npm run refresh-check -- --worker https://<your-worker>.workers.dev [--costs refresh-costs.json]
//
// The refresh-when-paid rule (README, step 7): a bundle is worth refreshing only after its own sales
// since its last upload have paid for that refresh. Reads your Worker's private /stats (settled sales
// only, your OWN_WALLETS never counted) and refresh-costs.json (what one refresh of each topic costs
// you in USDC), and says REFRESH or waiting per topic. Then the catalog (v2.1, step 8): which topics
// sell, which are about to drop off the x402 Bazaar, and which no outside buyer has paid for in 30 days.
// It reads and prints; it never pays for anything and never deletes anything.
//
// The upload token comes from the UPLOAD_TOKEN environment variable, else from .dev.vars. It is sent
// only to your Worker and never printed. The Worker URL can also come from WORKER_URL.
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Decimal USDC to 6-decimal atomic units (bigint), or null when malformed. "0" is allowed. */
export function usdcUnits(v) {
  const m = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(String(v ?? '').trim());
  return m ? BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0')) : null;
}

/** Atomic units back to a short dollar string. */
export function usd(units) {
  const n = Number(units) / 1e6;
  const s = n.toFixed(6).replace(/0+$/, ''); // at least two decimals, up to six
  return `$${(s.split('.')[1] ?? '').length < 2 ? n.toFixed(2) : s}`;
}

/**
 * One verdict per topic, from /stats and the costs file ({ "<topic>": "<USDC>" }).
 * due = sales since the last upload x the read charge >= that topic's refresh cost.
 */
export function decide(stats, costs) {
  const unit = usdcUnits(stats?.price_usdc);
  if (unit === null || unit === 0n) throw new Error('the Worker did not report a usable price_usdc');
  const onSale = new Map((stats.topics ?? []).map((t) => [t.topic, t]));
  const rows = [];
  for (const [topic, t] of onSale) {
    const sales = Number.isInteger(t.reads_since_update) && t.reads_since_update > 0 ? t.reads_since_update : 0;
    // v2.2: a topic with its own price earns at that price; older Workers report none, so the default applies.
    const own = usdcUnits(t.price_usdc);
    const earned = BigInt(sales) * (own !== null && own > 0n ? own : unit);
    if (!(topic in costs)) {
      rows.push({ topic, sales, earned, cost: null, due: false, note: 'no refresh cost set: add it to refresh-costs.json' });
      continue;
    }
    const cost = usdcUnits(costs[topic]);
    if (cost === null) {
      rows.push({ topic, sales, earned, cost: null, due: false, note: `refresh cost "${costs[topic]}" is not a USDC amount` });
      continue;
    }
    const due = earned >= cost;
    rows.push({ topic, sales, earned, cost, due, note: due ? 'REFRESH' : 'waiting' });
  }
  for (const topic of Object.keys(costs)) {
    if (!onSale.has(topic)) rows.push({ topic, sales: 0, earned: 0n, cost: usdcUnits(costs[topic]), due: false, note: 'not on sale yet: upload it first' });
  }
  return { unit, rows };
}

/** The x402 Bazaar drops a route this many days after its last settled payment (README, step 8). */
export const LISTING_DAYS = 30;
/** A topic whose last outside sale is at least this old has a week left before its listing lapses. */
export const AT_RISK_DAYS = 23;

/**
 * The catalog (v2.1, README step 8): one state per topic on sale, from /stats alone.
 * selling: an outside sale in the last 23 days. at risk: the last one 23 to 29 days ago, so the Bazaar
 * listing lapses within a week unless someone buys. new: never sold, uploaded under 30 days ago.
 * idle: no outside sale in 30 days or more, or never and older than that. Your own wallets' reads never
 * count (OWN_WALLETS), so a topic you paid to list can show idle while the Bazaar still lists it.
 */
export function catalog(stats, now = new Date()) {
  const DAY = 86_400_000;
  const daysSince = (iso) => {
    const t = Date.parse(iso ?? '');
    return Number.isFinite(t) ? Math.max(0, Math.floor((now.getTime() - t) / DAY)) : null;
  };
  return (stats?.topics ?? []).map((t) => {
    const reads = Number.isInteger(t.reads_total) && t.reads_total > 0 ? t.reads_total : 0;
    const idle = reads > 0 ? daysSince(t.last_read_at) : null;
    const age = daysSince(t.updated_at);
    const state = idle !== null && idle < AT_RISK_DAYS ? 'selling'
      : idle !== null && idle < LISTING_DAYS ? 'at risk'
      : reads === 0 && age !== null && age < LISTING_DAYS ? 'new'
      : 'idle';
    return { topic: t.topic, reads, idle_days: idle, age_days: age, state };
  });
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function uploadToken() {
  if (process.env.UPLOAD_TOKEN) return process.env.UPLOAD_TOKEN.trim();
  if (!existsSync('.dev.vars')) return '';
  const line = readFileSync('.dev.vars', 'utf8').split(/\r?\n/).find((l) => /^\s*UPLOAD_TOKEN\s*=/.test(l));
  return line ? line.slice(line.indexOf('=') + 1).trim().replace(/^"(.*)"$/, '$1') : '';
}

async function main() {
  const worker = (arg('worker') ?? process.env.WORKER_URL ?? '').replace(/\/+$/, '');
  const costsFile = arg('costs') ?? 'refresh-costs.json';
  if (!/^https?:\/\/[^/]+$/.test(worker)) throw new Error('give your Worker as --worker https://<your-worker>.workers.dev');
  if (!existsSync(costsFile)) throw new Error(`no ${costsFile}: copy refresh-costs.example.json to it and fill in your topics`);
  const costs = JSON.parse(readFileSync(costsFile, 'utf8'));
  if (!costs || typeof costs !== 'object' || Array.isArray(costs)) throw new Error(`${costsFile} must be an object of "<topic>": "<USDC>"`);
  const token = uploadToken();
  if (token.length < 32) throw new Error('set UPLOAD_TOKEN (environment variable or .dev.vars) to your Worker secret');

  const res = await fetch(`${worker}/stats`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) throw new Error('the Worker refused the upload token (401)');
  if (!res.ok) throw new Error(`${worker}/stats answered ${res.status}`);
  const stats = await res.json();
  const { unit, rows } = decide(stats, costs);

  console.log(`Sales since each bundle's last upload (${usd(unit)} a read):`);
  for (const r of rows) {
    const money = r.cost === null ? `${usd(r.earned)} earned` : `${usd(r.earned)} of the ${usd(r.cost)} a refresh costs`;
    console.log(`  ${r.topic}: ${r.sales} sale(s) = ${money}: ${r.note}`);
  }
  const due = rows.filter((r) => r.due).map((r) => r.topic);
  console.log(due.length
    ? `Refresh now: ${due.join(', ')}. Upload each one again afterwards; that resets its count.`
    : 'Nothing has paid for its refresh yet. Spend nothing; every bundle stays on sale.');

  const shelf = catalog(stats);
  const order = { selling: 0, 'at risk': 1, new: 2, idle: 3 };
  shelf.sort((x, y) => order[x.state] - order[y.state] || y.reads - x.reads || x.topic.localeCompare(y.topic));
  console.log(`\nCatalog (the x402 Bazaar drops a route ${LISTING_DAYS} days after its last payment):`);
  for (const t of shelf.filter((t) => t.state !== 'idle')) {
    const last = t.idle_days === null ? 'no outside sale yet' : `last outside sale ${t.idle_days} day(s) ago`;
    console.log(`  ${t.topic}: ${t.reads} sale(s), ${last}: ${t.state}`);
  }
  const idle = shelf.filter((t) => t.state === 'idle').map((t) => t.topic);
  if (idle.length) {
    console.log(`  ${idle.length} idle topic(s), no outside buyer in ${LISTING_DAYS}+ days: ${idle.join(', ')}.`);
    console.log('  Rework them like the ones that sell, or take them off sale: DELETE /upload/<topic> (README, step 8).');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`refresh-check: ${e.message}`);
    process.exit(1);
  });
}
