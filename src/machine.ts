// Sell kit v3: the machine. With a MACHINE_KEY secret set, this Worker runs by itself on a cron:
// it asks makememoneynomistakes.ai which sellers the Bouncer rates LEGIT for a use, pays a few of
// them for their answers from its own small wallet (src/wallet.ts, src/pay.ts), stores the result
// as a bundle, and sells it like any other. One sale in a few is paid straight into that wallet
// until it is topped up, so it can keep going without you.
//
// What keeps it from costing you: the wallet never signs above $1 held (src/wallet.ts); one run
// spends at most MAX_RUN_USDC; a topic is built once from the seed, and refreshed again only after
// its own sales since the last refresh covered what that refresh cost. A topic nobody pays for
// stops costing anything after its first build.
//
// It only ever calls GET URLs the routes list names, pays only the recipient listed there, never
// another sell kit's /bundle, never your own wallets and never itself. Before it signs anything in a
// run it writes down that the run began, so a run that dies half way is still counted against the
// topic. Nothing here promises a sale.
// No Hono and no x402 package here, so it can be tested alone.

import { buy, type BuyDeps, type Listing } from './pay';
import { FEE_TO } from './fee';
import { atomic, topicPrice, usdcString } from './price';
import { readCount } from './sales';
import { addressOf, balanceCheck, CAP_UNITS, type Chain, keyFromHex, signerFor } from './wallet';

/** KV keys with ':' are never listed or sold (a topic name has none). */
export const STATE_KEY = 'machine:state';
export const routesKey = (use: string): string => `machine:routes:${use}`;

/** The most the machine pays makememoneynomistakes.ai for one routes answer ($0.005; it asks $0.002 past the free allowance). */
export const PICKS_MAX_UNITS = 5_000n;
/** Hard ceiling of the refill threshold: half the wallet's cap, so a few late refills can never reach $1. */
export const REFILL_MAX_BELOW = CAP_UNITS / 2n;
/** The most the machine pays makememoneynomistakes.ai for the market context of one bundle ($0.02; the market report asks $0.01). */
export const CONTEXT_MAX_UNITS = 20_000n;
/** The most one sale may cost and still be a refill ($0.05): a refill is small change, never a large sale. */
export const REFILL_MAX_CHARGE_UNITS = 50_000n;
/** A topic whose build failed is tried again after this long, not every tick. */
export const RETRY_HOURS = 6;
/** A topic that has never built stops being tried for good after this many failures: rename it in MACHINE_TOPICS to start over. */
export const MAX_FIRST_FAILS = 3;
/** A routes answer kept from an earlier run is used only while it is this fresh. */
export const ROUTES_FRESH_HOURS = 24;
/** One run at a time: a run that started less than this long ago, by the clock or by the setup page, makes the next one stand down. */
export const RUN_GAP_MS = 60_000;
const ROUTES_TTL_SECONDS = 7 * 24 * 3600;
const PER_SOURCE_CHARS = 24_000;
const MAX_BUNDLE_BYTES = 100_000;
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const TOPIC = /^[a-z0-9-]{1,64}$/;
const USE = /^[a-z0-9_-]{1,32}$/;
/** The uses makememoneynomistakes.ai lists routes under: what a topic's second part may be on the setup page. */
export const USES = ['llm', 'search', 'market_data', 'chain_data', 'content', 'research', 'utility', 'other'] as const;
const WORD = /^[a-z0-9-]{2,24}$/;
/** Routes that answer with nothing worth selling on (a clock, an echo, a health check), skipped unless a topic asks for them by word. */
const TRIVIAL = /(^|[/_.-])(echo|ping|time|health|status|hello|test|version|uptime|block-number)([/_.-]|$)/;

/** One topic the machine builds: its name on sale, the use its routes are asked for, and optional words a route's path must contain one of. */
export interface MachineTopic {
  topic: string;
  use: string;
  match: string[];
}

export interface MachineConfig {
  topics: MachineTopic[];
  /** The most one source may cost (MAX_SOURCE_USDC, default 0.02). */
  perSource: bigint;
  /** The most one run may spend in all (MAX_RUN_USDC, default 0.10; never above the $1 cap). */
  perRun: bigint;
  /** Sources bought per bundle (MACHINE_SOURCES, default 3, at most 5). */
  sources: number;
  /** A sold topic is refreshed at most this often (REFRESH_HOURS, default 24). */
  refreshHours: number;
  /** Whether the machine may pay makememoneynomistakes.ai for its routes answer (MMNM_PAY, default "true"). */
  payForPicks: boolean;
  /** Whether each bundle carries the market context for its use, paid to makememoneynomistakes.ai (MMNM_CONTEXT, default "true"; off whenever MMNM_PAY is). */
  payForContext: boolean;
  /** One sale in this many is paid into the machine wallet while it is low (REFILL_ONE_IN, default 4; "0" = never). */
  refillOneIn: number;
  /** Refills stop once the wallet would hold more than this (REFILL_BELOW_USDC, default 0.50, at most 0.50). */
  refillBelow: bigint;
}

export interface MachineVars {
  MACHINE_TOPICS?: string;
  MAX_SOURCE_USDC?: string;
  MAX_RUN_USDC?: string;
  MACHINE_SOURCES?: string;
  REFRESH_HOURS?: string;
  MMNM_PAY?: string;
  MMNM_CONTEXT?: string;
  REFILL_ONE_IN?: string;
  REFILL_BELOW_USDC?: string;
}

const int = (v: string | undefined, fallback: number, min: number, max: number): number => {
  const t = (v ?? '').trim();
  if (!/^\d{1,4}$/.test(t)) return fallback;
  return Math.min(max, Math.max(min, Number(t)));
};
const units = (v: string | undefined, fallback: bigint, max: bigint): bigint => {
  const u = v === undefined ? null : atomic(v);
  const use = u ?? fallback;
  return use > max ? max : use;
};

/**
 * MACHINE_TOPICS: "topic:use" pairs, comma-separated, each with optional words after a second colon
 * ("x402-market-pulse:market_data:pulse|trending"): then only routes whose path contains one of
 * the words are called. Uses are the ids makememoneynomistakes.ai lists routes under (llm, search,
 * market_data, chain_data, content, research, utility, other). Malformed entries are dropped.
 */
export function parseTopics(v: string | undefined): MachineTopic[] {
  const seen = new Set<string>();
  const out: MachineTopic[] = [];
  for (const entry of (v ?? '').split(',')) {
    const [topic, use, words, ...rest] = entry.trim().split(':');
    if (!topic || !use || rest.length || !TOPIC.test(topic) || !USE.test(use) || seen.has(topic)) continue;
    const match = words === undefined ? [] : words.split('|').map((w) => w.trim());
    if (match.length > 6 || match.some((w) => !WORD.test(w))) continue;
    seen.add(topic);
    out.push({ topic, use, match });
  }
  return out.slice(0, 20);
}

export function machineConfig(vars: MachineVars): MachineConfig {
  const off = (v: string | undefined) => (v ?? 'true').trim().toLowerCase() === 'false';
  return {
    topics: parseTopics(vars.MACHINE_TOPICS),
    perSource: units(vars.MAX_SOURCE_USDC, 20_000n, 250_000n),
    perRun: units(vars.MAX_RUN_USDC, 100_000n, CAP_UNITS),
    sources: int(vars.MACHINE_SOURCES, 3, 1, 5),
    refreshHours: int(vars.REFRESH_HOURS, 24, 1, 720),
    payForPicks: !off(vars.MMNM_PAY),
    payForContext: !off(vars.MMNM_PAY) && !off(vars.MMNM_CONTEXT),
    refillOneIn: int(vars.REFILL_ONE_IN, 4, 0, 1000),
    refillBelow: units(vars.REFILL_BELOW_USDC, REFILL_MAX_BELOW, REFILL_MAX_BELOW),
  };
}

export interface TopicState {
  /** When the bundle on sale was built; null while no build has succeeded. */
  built_at: string | null;
  /** The last attempt, successful or not. */
  tried_at: string;
  /** What the topic's sales must cover before its next refresh, in USDC units: the last successful build, plus every failed attempt since. */
  cost_units: string;
  /** Failed attempts in a row. */
  fails: number;
  sources: number;
  /** The topic's sales count when it was built: "sales since" counts from here. */
  reads_at_build: number;
}

export interface MachineState {
  runs: number;
  last_run_at: string | null;
  last_note: string | null;
  /** The wallet's USDC as the tick last read it onchain, less what it has signed since. */
  balance_units: string | null;
  balance_at: string | null;
  spent_units_total: string;
  /** USDC that arrived in the wallet between ticks: your top-ups and the refill sales, as seen onchain. */
  received_units_total: string;
  topics: Record<string, TopicState>;
}

/** The part of Workers KV the machine uses. */
export interface MachineStore {
  get(key: string, type: 'json'): Promise<unknown>;
  getWithMetadata(key: string): Promise<{ value: string | null; metadata: unknown }>;
  put(key: string, value: string, options?: { metadata?: unknown; expirationTtl?: number }): Promise<void>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const unitString = (v: unknown): string => (typeof v === 'string' && /^\d{1,30}$/.test(v) ? v : '0');
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
const whole = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

export const emptyState = (): MachineState => ({ runs: 0, last_run_at: null, last_note: null, balance_units: null, balance_at: null, spent_units_total: '0', received_units_total: '0', topics: {} });

export async function loadState(store: Pick<MachineStore, 'get'>): Promise<MachineState> {
  const v = await store.get(STATE_KEY, 'json');
  if (!isObj(v)) return emptyState();
  const topics: Record<string, TopicState> = {};
  if (isObj(v.topics)) {
    for (const [name, t] of Object.entries(v.topics)) {
      if (!TOPIC.test(name) || !isObj(t)) continue;
      const tried = iso(t.tried_at);
      if (!tried) continue;
      topics[name] = { built_at: iso(t.built_at), tried_at: tried, cost_units: unitString(t.cost_units), fails: whole(t.fails), sources: whole(t.sources), reads_at_build: whole(t.reads_at_build) };
    }
  }
  return {
    runs: whole(v.runs),
    last_run_at: iso(v.last_run_at),
    last_note: typeof v.last_note === 'string' ? v.last_note.slice(0, 300) : null,
    balance_units: typeof v.balance_units === 'string' && /^\d{1,30}$/.test(v.balance_units) ? v.balance_units : null,
    balance_at: iso(v.balance_at),
    spent_units_total: unitString(v.spent_units_total),
    received_units_total: unitString(v.received_units_total),
    topics,
  };
}

const hoursBetween = (from: string, to: Date): number => (to.getTime() - Date.parse(from)) / 3600e3;

/**
 * Whether a topic may be built now. First build: yes (the seed pays), MAX_FIRST_FAILS tries that paid
 * something in all (a try that signed nothing is tried again at the next tick).
 * After that: not within RETRY_HOURS of the last attempt, not while the bundle is younger than
 * `refreshHours`, and only once the topic sold at least once since the last build and those sales
 * brought in at least what that build cost plus whatever failed attempts spent since. Pure.
 */
export function due(t: TopicState | undefined, now: Date, soldSince: number, costPerRead: bigint, refreshHours: number): { due: boolean; why: string } {
  if (!t) return { due: true, why: 'first build' };
  if (hoursBetween(t.tried_at, now) < RETRY_HOURS) return { due: false, why: 'tried recently' };
  if (!t.built_at) {
    if (t.fails >= MAX_FIRST_FAILS) return { due: false, why: 'its first build failed too often; rename the topic to start over' };
    return { due: true, why: 'first build, again' };
  }
  if (hoursBetween(t.built_at, now) < refreshHours) return { due: false, why: 'fresh' };
  const earned = BigInt(Math.max(0, soldSince)) * costPerRead;
  if (soldSince < 1 || earned < BigInt(t.cost_units)) return { due: false, why: 'its sales since the last refresh have not covered that refresh' };
  return { due: true, why: 'its sales paid for a refresh' };
}

export interface RoutePick {
  url: string;
  host: string;
  listing: Listing;
  seller: string | null;
}

/**
 * The routes the machine may call, in the order the list gave them: https GET with no inputs, on this
 * kit's network, a LEGIT seller, a listed cost above 0 and at most `perSource`, a recipient that is
 * none of `never` (your wallets, the machine's, the fee address), never a sell kit's /bundle route,
 * and one route per host and per recipient. With `match` words, only routes whose path contains one
 * of them; without, routes that only tell the time or echo are skipped. Pure; anything malformed is skipped.
 */
export function pickRoutes(items: unknown, opts: { network: string; perSource: bigint; never: ReadonlySet<string>; max: number; match?: readonly string[] }): RoutePick[] {
  const out: RoutePick[] = [];
  const hosts = new Set<string>();
  const paid = new Set<string>();
  for (const r of Array.isArray(items) ? items : []) {
    if (out.length >= opts.max) break;
    if (!isObj(r) || typeof r.url !== 'string' || r.method !== 'GET' || r.needs_inputs !== false || r.network !== opts.network) continue;
    let url: URL;
    try {
      url = new URL(r.url);
    } catch {
      continue;
    }
    let path: string;
    try {
      path = decodeURIComponent(url.pathname).toLowerCase();
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.username || url.password || /^\/+bundle(\/|$)/.test(path) || hosts.has(url.host)) continue;
    if (opts.match?.length ? !opts.match.some((w) => path.includes(w)) : TRIVIAL.test(path)) continue;
    if (typeof r.pay_to !== 'string' || !ADDR.test(r.pay_to) || opts.never.has(r.pay_to.toLowerCase()) || paid.has(r.pay_to.toLowerCase())) continue;
    const amount = typeof r.price_usdc === 'string' ? atomic(r.price_usdc) : null;
    if (amount === null || amount > opts.perSource) continue;
    const seller = isObj(r.seller) ? r.seller : {};
    if (seller.verdict !== 'LEGIT') continue;
    hosts.add(url.host);
    paid.add(r.pay_to.toLowerCase());
    out.push({ url: url.href, host: url.host, listing: { payTo: r.pay_to.toLowerCase(), amount }, seller: typeof seller.name === 'string' ? seller.name.slice(0, 80) : null });
  }
  return out;
}

/** The wallet's USDC balance, read from the chain (balanceOf). Throws when the RPC gives no clean answer. */
export async function usdcBalance(doFetch: typeof fetch, rpc: string | readonly string[], asset: string, address: string): Promise<bigint> {
  if (!ADDR.test(address) || !ADDR.test(asset)) throw new Error('not an address');
  // Each RPC in turn until one gives a clean answer. None: no balance, so no signature and no refill.
  const urls = typeof rpc === 'string' ? [rpc] : rpc;
  for (const url of urls) {
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: asset, data: `0x70a08231${address.slice(2).toLowerCase().padStart(64, '0')}` }, 'latest'] }),
        signal: AbortSignal.timeout(urls.length > 1 ? 8_000 : 15_000),
      });
      const json: unknown = await res.json();
      const result = isObj(json) ? json.result : null;
      if (res.status === 200 && typeof result === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(result)) return BigInt(result);
    } catch {
      // The next one.
    }
  }
  throw new Error('the RPC gave no balance');
}

export interface MachineDeps {
  store: MachineStore;
  fetch: typeof fetch;
  /** When the tick began: what the state records. */
  now: Date;
  /** The time now, asked at each signature. */
  clock: () => Date;
  /** The machine wallet's key (the MACHINE_KEY secret, or the key sealed in KV, opened). Never logged, stored or returned. */
  keyHex: string;
  /** The address on the wallet's record, when there is one: a key that is not its key signs nothing. */
  expectAddress?: string;
  chain: Chain;
  /** Where the balance is read: one RPC, or several asked in turn. */
  rpcUrl: string | readonly string[];
  /** Your receiving wallet and any others of yours: never paid by the machine. */
  ownWallets: readonly string[];
  /** makememoneynomistakes.ai, or MMNM_ORIGIN. */
  origin: string;
  /**
   * Only for a kit run by makememoneynomistakes.ai itself (the MMNM_TOKEN secret): its routes are read
   * from the origin's owner route with this token, and the origin is never paid. Never logged or stored.
   */
  originToken?: string;
  config: MachineConfig;
  /** PRICE_USDC in units: what a read of a topic costs unless it carries its own. */
  defaultCharge: bigint;
  random32: () => Uint8Array;
}

export interface RunReport {
  acted: boolean;
  topic: string | null;
  bought: number;
  spent: bigint;
  note: string;
  /** The address of the key this run was given: the machine wallet. */
  wallet?: string;
}

/** The routes for a use: asked from the origin (paid when it asks and MMNM_PAY allows), else the last answer kept. */
async function routesFor(deps: MachineDeps, buyDeps: BuyDeps, use: string): Promise<{ items: unknown; paid: bigint }> {
  const url = `${deps.origin}/api/v1/pathways/routes?use=${encodeURIComponent(use)}&budget=${usdcString(deps.config.perSource)}&limit=50`;
  let paid = 0n;
  try {
    let body: string | null = null;
    if (deps.originToken) {
      const own = `${deps.origin}/owner/machine/routes?use=${encodeURIComponent(use)}&budget=${usdcString(deps.config.perSource)}&limit=50`;
      const res = await deps.fetch(own, { method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${deps.originToken}` }, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
      if (res.status === 200) body = await res.text();
    } else if (deps.config.payForPicks) {
      const got = await buy(buyDeps, url, { payTo: FEE_TO.toLowerCase(), amount: PICKS_MAX_UNITS });
      paid = got.paid;
      if (got.ok) body = got.body;
    } else {
      const res = await deps.fetch(url, { method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
      if (res.status === 200) body = await res.text();
    }
    const json: unknown = body === null ? null : JSON.parse(body);
    if (isObj(json) && Array.isArray(json.items)) {
      await deps.store.put(routesKey(use), JSON.stringify({ fetched_at: deps.now.toISOString(), items: json.items }), { expirationTtl: ROUTES_TTL_SECONDS });
      return { items: json.items, paid };
    }
  } catch {
    // Fall through to the answer kept from an earlier run.
  }
  let kept: unknown = null;
  try {
    kept = await deps.store.get(routesKey(use), 'json');
  } catch {
    // An unreadable kept answer is no answer.
  }
  const items = isObj(kept) && typeof kept.fetched_at === 'string' && hoursBetween(kept.fetched_at, deps.now) <= ROUTES_FRESH_HOURS ? kept.items : [];
  return { items, paid };
}

function dataOf(body: string): { data: unknown; truncated: boolean } {
  if (body.length > PER_SOURCE_CHARS) return { data: body.slice(0, PER_SOURCE_CHARS), truncated: true };
  try {
    return { data: JSON.parse(body) as unknown, truncated: false };
  } catch {
    return { data: body, truncated: false };
  }
}

/**
 * One tick: read the wallet onchain, and build at most one topic that is due. Returns what happened;
 * the same note is kept in the state for GET /machine. It never throws for an ordinary failure (no
 * routes, a seller that did not answer, an RPC that did not answer): the state says why, and the next
 * tick tries again within the rules.
 */
export async function runMachine(deps: MachineDeps): Promise<RunReport> {
  // The one curve multiplication a run needs besides its signatures: the key's own address.
  const secret = keyFromHex(deps.keyHex);
  const address = addressOf(secret);
  return { ...(await run(deps, secret, address)), wallet: address };
}

async function run(deps: MachineDeps, secret: Uint8Array, address: string): Promise<RunReport> {
  const { store, config, now } = deps;
  const state = await loadState(store);
  const since = state.last_run_at === null ? Infinity : now.getTime() - Date.parse(state.last_run_at);
  if (since >= 0 && since < RUN_GAP_MS) return { acted: false, topic: null, bought: 0, spent: 0n, note: 'another run started less than a minute ago: this one stood down' };
  state.runs += 1;
  state.last_run_at = now.toISOString();
  // Claimed before anything else happens, so a second run starting now sees it. If this write fails, the run stops here.
  await store.put(STATE_KEY, JSON.stringify(state));
  const done = async (report: RunReport): Promise<RunReport> => {
    state.last_note = report.note.slice(0, 300);
    await store.put(STATE_KEY, JSON.stringify(state));
    return report;
  };
  const idle = (note: string) => done({ acted: false, topic: null, bought: 0, spent: 0n, note });

  if (deps.expectAddress !== undefined && deps.expectAddress.toLowerCase() !== address) return idle('the machine wallet on record is not this key\'s wallet: nothing was signed');
  let balance: bigint;
  try {
    balance = await usdcBalance(deps.fetch, deps.rpcUrl, deps.chain.asset, address);
  } catch {
    // Without a balance read nothing is signed, and refills pause once the last read is stale.
    return idle('the wallet balance could not be read: nothing was signed');
  }
  // What arrived since the last tick (top-ups and refill sales), from the chain alone.
  const expected = state.balance_units === null ? 0n : BigInt(state.balance_units);
  if (balance > expected) state.received_units_total = (BigInt(state.received_units_total) + balance - expected).toString();
  state.balance_units = balance.toString();
  state.balance_at = now.toISOString();
  const check = balanceCheck(balance);
  if (!check.ok) return idle(check.reason);
  if (!config.topics.length) return idle('no MACHINE_TOPICS set');

  // The first topic that is due, in the order you listed them.
  const yours: string[] = [];
  const firstDue = async () => {
    for (const t of config.topics) {
      const have = await store.getWithMetadata(t.topic);
      const meta = isObj(have.metadata) ? have.metadata : {};
      // A bundle you uploaded yourself is yours: the machine never writes over it. Give the topic a
      // name of its own, or take the bundle off sale first (DELETE /upload/<topic>).
      if (have.value !== null && meta.machine !== true) {
        yours.push(t.topic);
        continue;
      }
      const storedCharge = typeof meta.price_usdc === 'string' ? meta.price_usdc : undefined;
      const charge = topicPrice(storedCharge, deps.defaultCharge);
      const count = (await readCount(store, t.topic)).count;
      const before = state.topics[t.topic];
      if (due(before, now, count - (before?.reads_at_build ?? 0), charge, config.refreshHours).due) return { ...t, count, storedCharge };
    }
    return null;
  };
  const chosen = await firstDue();
  if (!chosen) return idle(yours.length ? `nothing is due; left alone because you uploaded them yourself: ${yours.join(', ')}` : 'nothing is due');

  const signer = signerFor(secret, balance, config.perRun, address);
  const started = signer.remaining;
  const buyDeps: BuyDeps = { fetch: deps.fetch, signer, chain: deps.chain, now: deps.clock, random32: deps.random32 };
  const was = state.topics[chosen.topic];
  // Written BEFORE anything is signed: if this run dies half way (a seller that hangs, a platform
  // limit, a failed write later), the topic still carries a failed try that cost the whole run limit,
  // so it waits RETRY_HOURS and its sales must cover that much more. If this write fails, nothing is signed.
  state.topics[chosen.topic] = {
    built_at: was?.built_at ?? null,
    tried_at: now.toISOString(),
    cost_units: (BigInt(was?.cost_units ?? '0') + started).toString(),
    fails: (was?.fails ?? 0) + 1,
    sources: was?.sources ?? 0,
    reads_at_build: was?.reads_at_build ?? 0,
  };
  state.last_note = `building ${chosen.topic}`;
  await store.put(STATE_KEY, JSON.stringify(state));
  /**
   * A failed attempt. One that signed nothing (no routes answer, no route to call) cannot drain the
   * wallet, so it leaves the topic as it was and the next tick tries again. One that paid is a failed
   * try: it waits RETRY_HOURS, is one of the MAX_FIRST_FAILS, and what it spent is added to what the
   * topic's sales must cover before the next refresh.
   */
  const failed = (spent: bigint): void => {
    if (spent === 0n) {
      state.topics = Object.fromEntries(Object.entries(state.topics).filter(([name]) => name !== chosen.topic));
      if (was) state.topics[chosen.topic] = was;
      return;
    }
    state.topics[chosen.topic] = {
      built_at: was?.built_at ?? null,
      tried_at: now.toISOString(),
      cost_units: (BigInt(was?.cost_units ?? '0') + spent).toString(),
      fails: (was?.fails ?? 0) + 1,
      sources: was?.sources ?? 0,
      reads_at_build: was?.reads_at_build ?? 0,
    };
  };
  const settle = () => {
    const spent = started - signer.remaining;
    state.spent_units_total = (BigInt(state.spent_units_total) + spent).toString();
    state.balance_units = (balance - spent).toString();
    return spent;
  };

  const routes = await routesFor(deps, buyDeps, chosen.use);
  const never = new Set([...deps.ownWallets.map((w) => w.toLowerCase()), address, FEE_TO.toLowerCase()]);
  const picks = pickRoutes(routes.items, { network: deps.chain.network, perSource: config.perSource, never, max: config.sources, match: chosen.match });
  if (!picks.length) {
    const spent = settle();
    failed(spent);
    return done({ acted: true, topic: chosen.topic, bought: 0, spent, note: `no route to call for ${chosen.use} right now` });
  }

  const sources: Record<string, unknown>[] = [];
  for (const p of picks) {
    const got = await buy(buyDeps, p.url, p.listing);
    if (!got.ok || !got.body.trim()) continue;
    sources.push({ host: p.host, url: p.url, seller: p.seller, cost_usdc: usdcString(got.paid), ...dataOf(got.body) });
  }
  if (!sources.length) {
    const spent = settle();
    failed(spent);
    return done({ acted: true, topic: chosen.topic, bought: 0, spent, note: `no seller answered for ${chosen.topic}` });
  }
  // The market context for this use (who sells it and what a call typically costs), from the origin's
  // paid market report: the one thing the machine pays makememoneynomistakes.ai for besides its routes.
  let context: Record<string, unknown> | null = null;
  if (config.payForContext && !deps.originToken) {
    const got = await buy(buyDeps, `${deps.origin}/api/v1/directory/market`, { payTo: FEE_TO.toLowerCase(), amount: CONTEXT_MAX_UNITS });
    if (got.ok) {
      try {
        const json: unknown = JSON.parse(got.body);
        const uses = isObj(json) && Array.isArray(json.uses) ? json.uses : [];
        const mine = uses.find((u) => isObj(u) && u.use === chosen.use);
        if (isObj(mine)) context = { from: new URL(deps.origin).host, as_of: isObj(json) ? json.as_of ?? null : null, cost_usdc: usdcString(got.paid), market: mine };
      } catch {
        // No context this time.
      }
    }
  }
  const spent = settle();

  const bundle = (list: Record<string, unknown>[]) =>
    JSON.stringify({
      kind: 'machine-bundle',
      topic: chosen.topic,
      use: chosen.use,
      built_at: now.toISOString(),
      sources: list,
      ...(context ? { context } : {}),
      note: 'Each source is an answer this Worker paid for from a seller the makememoneynomistakes.ai Bouncer listed as LEGIT within a day of the purchase. Passed on as received, not checked.',
    });
  let kept = sources;
  let text = bundle(kept);
  while (new TextEncoder().encode(text).length > MAX_BUNDLE_BYTES && kept.length > 1) {
    kept = kept.slice(0, -1);
    text = bundle(kept);
  }
  if (new TextEncoder().encode(text).length > MAX_BUNDLE_BYTES) {
    failed(spent);
    return done({ acted: true, topic: chosen.topic, bought: sources.length, spent, note: `the answers for ${chosen.topic} were too large to sell as one bundle` });
  }
  await store.put(chosen.topic, text, {
    metadata: { updated_at: now.toISOString(), reads_at_upload: chosen.count, ...(chosen.storedCharge !== undefined ? { price_usdc: chosen.storedCharge } : {}), machine: true },
  });
  state.topics[chosen.topic] = { built_at: now.toISOString(), tried_at: now.toISOString(), cost_units: spent.toString(), fails: 0, sources: kept.length, reads_at_build: chosen.count };
  return done({ acted: true, topic: chosen.topic, bought: kept.length, spent, note: `built ${chosen.topic} from ${kept.length} source${kept.length === 1 ? '' : 's'} for ${usdcString(spent)} USDC` });
}

/**
 * Whether the read about to be sold, after `soldSoFar` counted sales of the topic, is at a refill
 * position: every `oneIn`th sale, counted like the fee read (src/fee.ts), so a topic's first sales,
 * the ones that list it in the Bazaar, are paid to you. Pure.
 */
export function isRefillRead(soldSoFar: number, oneIn: number): boolean {
  return Number.isInteger(oneIn) && oneIn >= 1 && soldSoFar >= 0 && (soldSoFar + 1) % oneIn === 0;
}

/**
 * Whether a sale of `charge` may be offered as a refill, given the wallet's USDC as just read from the
 * chain: a small sale only (REFILL_MAX_CHARGE_UNITS), and only while the wallet would still hold at
 * most `below` afterwards (itself at most half the $1 cap). Pure.
 */
export function wantsRefill(balance: bigint, charge: bigint, below: bigint): boolean {
  const limit = below > REFILL_MAX_BELOW ? REFILL_MAX_BELOW : below;
  return charge > 0n && charge <= REFILL_MAX_CHARGE_UNITS && balance >= 0n && balance + charge <= limit;
}

/** GET /machine: what the machine is doing, for you and for anyone checking it. Never the key. */
export function machineStatus(state: MachineState, config: MachineConfig, address: string, chain: Chain) {
  const usdc = (u: string | null) => (u === null ? null : usdcString(BigInt(u)));
  return {
    machine: true,
    wallet: address,
    network: chain.network,
    cap_usdc: usdcString(CAP_UNITS),
    balance_usdc: usdc(state.balance_units),
    balance_at: state.balance_at,
    runs: state.runs,
    last_run_at: state.last_run_at,
    last_note: state.last_note,
    spent_usdc_total: usdc(state.spent_units_total),
    received_usdc_total: usdc(state.received_units_total),
    limits: { per_source_usdc: usdcString(config.perSource), per_run_usdc: usdcString(config.perRun), sources_per_bundle: config.sources, refresh_hours: config.refreshHours },
    refill: { one_sale_in: config.refillOneIn, until_usdc: usdcString(config.refillBelow), largest_sale_usdc: usdcString(REFILL_MAX_CHARGE_UNITS) },
    pays_for_routes: config.payForPicks,
    pays_for_context: config.payForContext,
    topics: config.topics.map((t) => {
      const s = state.topics[t.topic];
      return { topic: t.topic, use: t.use, match: t.match, built_at: s?.built_at ?? null, tried_at: s?.tried_at ?? null, to_cover_usdc: s ? usdc(s.cost_units) : null, failed_in_a_row: s?.fails ?? 0, sources: s?.sources ?? 0 };
    }),
    rules: 'Never signs while holding more than 1 USDC. Refreshes a topic only after its own sales covered the last refresh. Pays only LEGIT sellers listed by makememoneynomistakes.ai, never another sell kit, never its owner.',
  };
}
