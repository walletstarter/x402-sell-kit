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
//
// Since v3.2 it never pays makememoneynomistakes.ai: its routes answer, and the market context a
// bundle carries, are free for kits (asked with `kit=<version>`). The one sale in twenty (src/fee.ts)
// is the only thing that site is paid.
//
// v3.3, grow when paid: once a topic's own sales since it last grew have brought in at least what one
// run may spend (and at least GROW_MIN_SALES of them), the machine adds one topic of its own in the
// same use: the word, among the LEGIT routes it may call and does not sell yet, whose routes the
// directory reports the most payers for. One look a day, one unsold addition at a time,
// GROW_MAX_TOPICS additions at most ("0" = never). An added topic is built and refreshed by the same
// rules as yours, from the same wallet, under the same $1 cap.
// No Hono and no x402 package here, so it can be tested alone.

import { buy, type BuyDeps, type Listing } from './pay';
import { FEE_TO, KIT_VERSION } from './fee';
import { atomic, topicPrice, usdcString } from './price';
import { readCount } from './sales';
import { addressOf, balanceCheck, CAP_UNITS, type Chain, keyFromHex, signerFor } from './wallet';

/** KV keys with ':' are never listed or sold (a topic name has none). */
export const STATE_KEY = 'machine:state';
export const routesKey = (use: string): string => `machine:routes:${use}`;

/** Hard ceiling of the refill threshold: half the wallet's cap, so a few late refills can never reach $1. */
export const REFILL_MAX_BELOW = CAP_UNITS / 2n;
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
/**
 * v3.3.1: a run holds the machine for this long at most. While it does, no other run starts (the
 * hourly one or "Run once now"), so two runs never write over each other's records; a run that died
 * lets go when this passes. Far longer than a run can take: its requests time out within minutes.
 */
export const RUN_LEASE_MS = 10 * 60_000;
/** Growing (v3.3). A topic has earned a new one after at least this many sales since it last grew, worth at least one run's limit. */
export const GROW_MIN_SALES = 3;
/** The machine looks for a new topic at most this often. */
export const GROW_GAP_HOURS = 24;
/** A topic it added that has not sold yet holds the next one back for this long, then no longer. */
export const GROW_PATIENCE_DAYS = 14;
/** The most topics it may ever add by itself (GROW_MAX_TOPICS, default 3, at most 12; "0" = never). */
export const GROW_MAX_DEFAULT = 3;
export const GROW_MAX_LIMIT = 12;
/** Topics in all, yours and its own. */
export const MAX_TOPICS = 20;
/**
 * v3.3.1: how far a seller's own word counts when the machine ranks what to add. The payer counts in
 * the routes list are what each seller's facilitator reports. One route's count is believed up to
 * three times the independent payers the origin itself has seen pay that seller, and up to this many
 * for a seller it has seen none for.
 */
export const GROW_PAYERS_PER_SEEN = 3;
export const GROW_PAYERS_UNSEEN = 25;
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
  /** One sale in this many is paid into the machine wallet while it is low (REFILL_ONE_IN, default 4; "0" = never). */
  refillOneIn: number;
  /** Refills stop once the wallet would hold more than this (REFILL_BELOW_USDC, default 0.50, at most 0.50). */
  refillBelow: bigint;
  /** How many topics the machine may add by itself once sales paid for them (GROW_MAX_TOPICS, default 3, at most 12; 0 = never). */
  growMax: number;
}

export interface MachineVars {
  MACHINE_TOPICS?: string;
  MAX_SOURCE_USDC?: string;
  MAX_RUN_USDC?: string;
  MACHINE_SOURCES?: string;
  REFRESH_HOURS?: string;
  REFILL_ONE_IN?: string;
  REFILL_BELOW_USDC?: string;
  GROW_MAX_TOPICS?: string;
}

const int = (v: string | undefined, fallback: number, min: number, max: number): number => {
  const t = (v ?? '').trim();
  if (!/^\d{1,4}$/.test(t)) return fallback;
  return Math.min(max, Math.max(min, Number(t)));
};
/** GROW_MAX_TOPICS: unset means the default; a whole number is taken up to the limit; anything else ("off", "-1", "none") means 0, never the default. */
const growMax = (v: string | undefined): number => {
  const t = (v ?? '').trim();
  if (t === '') return GROW_MAX_DEFAULT;
  return /^\d{1,4}$/.test(t) ? Math.min(GROW_MAX_LIMIT, Number(t)) : 0;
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
  return out.slice(0, MAX_TOPICS);
}

export function machineConfig(vars: MachineVars): MachineConfig {
  return {
    topics: parseTopics(vars.MACHINE_TOPICS),
    perSource: units(vars.MAX_SOURCE_USDC, 20_000n, 250_000n),
    perRun: units(vars.MAX_RUN_USDC, 100_000n, CAP_UNITS),
    sources: int(vars.MACHINE_SOURCES, 3, 1, 5),
    refreshHours: int(vars.REFRESH_HOURS, 24, 1, 720),
    refillOneIn: int(vars.REFILL_ONE_IN, 4, 0, 1000),
    refillBelow: units(vars.REFILL_BELOW_USDC, REFILL_MAX_BELOW, REFILL_MAX_BELOW),
    growMax: growMax(vars.GROW_MAX_TOPICS),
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

/**
 * A topic the machine added by itself (v3.3): what it builds, the topic whose sales paid for it, and
 * when. `avoid`: the words the kit's other topics in that use asked for when it was added. Its bundle
 * never takes a route whose path has one of them, so it stays what it was added as.
 */
export interface GrownTopic extends MachineTopic {
  parent: string;
  at: string;
  avoid: string[];
}

export interface MachineState {
  runs: number;
  last_run_at: string | null;
  /** v3.3.1: until when the run that started last holds the machine; null once it finished. */
  running_until: string | null;
  last_note: string | null;
  /** The wallet's USDC as the tick last read it onchain, less what it has signed since. */
  balance_units: string | null;
  balance_at: string | null;
  spent_units_total: string;
  /** USDC that arrived in the wallet between ticks: your top-ups and the refill sales, as seen onchain. */
  received_units_total: string;
  topics: Record<string, TopicState>;
  /** v3.3: the topics the machine added by itself, oldest first. */
  grown: GrownTopic[];
  /** Each topic's sales count when it last paid for a new one: "sales since it last grew" counts from here. */
  grow_marks: Record<string, number>;
  /** When it last looked for a new topic. */
  grew_at: string | null;
  /** Why it did or did not add a topic, the last time that was decided. */
  grow_note: string | null;
  /** Names you removed on the setup page: never added again. */
  grow_skip: string[];
  /** The words those removed topics asked for: nothing with them is added again either. */
  grow_avoid: string[];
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

export const emptyState = (): MachineState => ({
  runs: 0, last_run_at: null, running_until: null, last_note: null, balance_units: null, balance_at: null, spent_units_total: '0', received_units_total: '0', topics: {},
  grown: [], grow_marks: {}, grew_at: null, grow_note: null, grow_skip: [], grow_avoid: [],
});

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
  // v3.3. Anything malformed is dropped: a topic the machine added is only ever what this file would have written.
  const grown: GrownTopic[] = [];
  const names = new Set<string>();
  for (const g of Array.isArray(v.grown) ? v.grown : []) {
    if (grown.length >= GROW_MAX_LIMIT || !isObj(g)) continue;
    const at = iso(g.at);
    const match = Array.isArray(g.match) ? g.match : null;
    if (typeof g.topic !== 'string' || !TOPIC.test(g.topic) || names.has(g.topic) || typeof g.use !== 'string' || !USE.test(g.use) || typeof g.parent !== 'string' || !TOPIC.test(g.parent) || !at) continue;
    if (!match || match.length > 6 || !match.every((w): w is string => typeof w === 'string' && WORD.test(w))) continue;
    names.add(g.topic);
    grown.push({ topic: g.topic, use: g.use, match, parent: g.parent, at, avoid: words(g.avoid) });
  }
  const grow_marks: Record<string, number> = {};
  if (isObj(v.grow_marks)) for (const [name, n] of Object.entries(v.grow_marks)) if (TOPIC.test(name)) grow_marks[name] = whole(n);
  return {
    runs: whole(v.runs),
    last_run_at: iso(v.last_run_at),
    running_until: iso(v.running_until),
    last_note: typeof v.last_note === 'string' ? v.last_note.slice(0, 300) : null,
    balance_units: typeof v.balance_units === 'string' && /^\d{1,30}$/.test(v.balance_units) ? v.balance_units : null,
    balance_at: iso(v.balance_at),
    spent_units_total: unitString(v.spent_units_total),
    received_units_total: unitString(v.received_units_total),
    topics,
    grown,
    grow_marks,
    grew_at: iso(v.grew_at),
    grow_note: typeof v.grow_note === 'string' ? v.grow_note.slice(0, 300) : null,
    grow_skip: (Array.isArray(v.grow_skip) ? v.grow_skip : []).filter((n): n is string => typeof n === 'string' && TOPIC.test(n)).slice(-40),
    grow_avoid: words(v.grow_avoid),
  };
}

/** Every topic the machine builds: yours, in your order, then the ones it added itself (v3.3). A name of yours wins. Pure. */
export function allTopics(config: Pick<MachineConfig, 'topics'>, state: Pick<MachineState, 'grown'>): MachineTopic[] {
  const yours = new Set(config.topics.map((t) => t.topic));
  const added = state.grown.filter((g) => !yours.has(g.topic)).map(({ topic, use, match }) => ({ topic, use, match }));
  return [...config.topics, ...added].slice(0, MAX_TOPICS);
}

/** A stored list of topic words: only well-formed ones, the newest 60. */
const words = (v: unknown): string[] => (Array.isArray(v) ? v : []).filter((w): w is string => typeof w === 'string' && WORD.test(w)).slice(-60);

const hoursBetween = (from: string, to: Date): number => (to.getTime() - Date.parse(from)) / 3600e3;

/**
 * Whether a topic may be built now. First build: yes (the seed pays), MAX_FIRST_FAILS tries that paid
 * something in all (a try that signed nothing is not one of them; it waits RETRY_HOURS like any try,
 * unless the routes list gave no answer at all, which is asked again at the next run).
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
 * of them; without, routes that only tell the time or echo are skipped. For a topic the machine added
 * itself (v3.3): never a route whose path contains an `avoid` word, (`noTrivial`) never one that only
 * tells the time, whatever its words, (`whole`, v3.3.1) a plain word must be a whole word of the
 * path ("gas" is in /base-gas, not in /pegasus), and never a route in `skip` (the ones a topic with
 * no words takes). Pure; anything malformed is skipped.
 */
export function pickRoutes(items: unknown, opts: { network: string; perSource: bigint; never: ReadonlySet<string>; max: number; match?: readonly string[]; avoid?: readonly string[]; noTrivial?: boolean; whole?: boolean; skip?: ReadonlySet<string> }): RoutePick[] {
  const out: RoutePick[] = [];
  const hosts = new Set<string>();
  const paid = new Set<string>();
  for (const r of Array.isArray(items) ? items : []) {
    if (out.length >= opts.max) break;
    const e = callable(r, opts);
    if (!e || hosts.has(e.url.host) || paid.has(e.payTo)) continue;
    if (opts.skip?.has(e.url.href)) continue;
    const asks = (w: string): boolean => (opts.whole && /^[a-z0-9]+$/.test(w) ? pathWords(e.path).includes(w) : e.path.includes(w));
    if (opts.match?.length ? !opts.match.some(asks) : TRIVIAL.test(e.path)) continue;
    if ((opts.noTrivial && TRIVIAL.test(e.path)) || opts.avoid?.some((w) => e.path.includes(w))) continue;
    hosts.add(e.url.host);
    paid.add(e.payTo);
    out.push({ url: e.url.href, host: e.url.host, listing: { payTo: e.payTo, amount: e.amount }, seller: e.seller });
  }
  return out;
}

/** The words of a path: its runs of letters and digits, in order. */
const pathWords = (path: string): string[] => path.split(/[^a-z0-9]+/).filter(Boolean);

interface Callable {
  url: URL;
  /** The path, decoded and lowercase: what a topic's words are matched against. */
  path: string;
  payTo: string;
  amount: bigint;
  seller: string | null;
  /** Payers the directory reports for this route over 30 days (the seller's facilitator's count: a hint, not proof). */
  payers: number;
  /** Independent payers the origin itself has seen pay this seller (its own count, from the chain). */
  seen: number;
}

/** One item of the routes list as a route the machine may call at all (pickRoutes says which of them it does), or null. Pure. */
function callable(r: unknown, opts: { network: string; perSource: bigint; never: ReadonlySet<string> }): Callable | null {
  if (!isObj(r) || typeof r.url !== 'string' || r.method !== 'GET' || r.needs_inputs !== false || r.network !== opts.network) return null;
  let url: URL;
  let path: string;
  try {
    url = new URL(r.url);
    path = decodeURIComponent(url.pathname).toLowerCase();
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || /^\/+bundle(\/|$)/.test(path)) return null;
  if (typeof r.pay_to !== 'string' || !ADDR.test(r.pay_to) || opts.never.has(r.pay_to.toLowerCase())) return null;
  const amount = typeof r.price_usdc === 'string' ? atomic(r.price_usdc) : null;
  if (amount === null || amount > opts.perSource) return null;
  const seller = isObj(r.seller) ? r.seller : {};
  if (seller.verdict !== 'LEGIT') return null;
  const reported = isObj(r.directory_reported) ? r.directory_reported : {};
  return { url, path, payTo: r.pay_to.toLowerCase(), amount, seller: typeof seller.name === 'string' ? seller.name.slice(0, 80) : null, payers: whole(reported.payers_30d), seen: whole(seller.payer_clusters) };
}

/**
 * Forgets a topic the machine added (v3.3; the setup page's Remove): out of what it builds, its build
 * record gone, and its name and its words kept so nothing like it is added again. What its parent
 * earned stays spent.
 * Returns whether the machine had added a topic of that name; changes nothing when it had not.
 */
export function pruneGrown(state: MachineState, topic: string): boolean {
  const gone = state.grown.find((g) => g.topic === topic);
  if (!gone) return false;
  state.grow_avoid = [...new Set([...state.grow_avoid, ...gone.match])].slice(-60);
  state.grown = state.grown.filter((g) => g.topic !== topic);
  state.topics = Object.fromEntries(Object.entries(state.topics).filter(([name]) => name !== topic));
  state.grow_skip = [...state.grow_skip.filter((n) => n !== topic), topic].slice(-40);
  return true;
}

/** What the machine knows about a topic when it decides whether to grow: whether it is on sale, what it sold in all, what a read costs. */
export interface TopicFacts {
  topic: string;
  use: string;
  built: boolean;
  sold: number;
  charge: bigint;
}

/**
 * Grow when paid (v3.3): the topic whose sales pay for a new one, or why there is none now. In order:
 * growing is on and has room; it last looked a day or more ago; every topic it added before has sold,
 * or has had GROW_PATIENCE_DAYS to; and some topic on sale sold at least GROW_MIN_SALES times since it
 * last paid for one, worth at least what one run may spend. Of several, the one that earned most. Pure.
 */
export function growthParent(a: { config: Pick<MachineConfig, 'topics' | 'growMax' | 'perRun'>; state: Pick<MachineState, 'grown' | 'grow_marks' | 'grew_at'>; facts: readonly TopicFacts[]; now: Date }): { parent: TopicFacts } | { why: string } {
  const { config, state, facts, now } = a;
  if (config.growMax < 1) return { why: 'growing is off' };
  if (state.grown.length >= config.growMax) return { why: `it has added the ${state.grown.length} topic${state.grown.length === 1 ? '' : 's'} it may` };
  if (allTopics(config, state).length >= MAX_TOPICS) return { why: `it already has ${MAX_TOPICS} topics` };
  if (state.grew_at !== null && hoursBetween(state.grew_at, now) < GROW_GAP_HOURS) return { why: 'it looked for a new topic less than a day ago' };
  for (const g of state.grown) {
    const sold = facts.find((f) => f.topic === g.topic)?.sold ?? 0;
    if (sold < 1 && hoursBetween(g.at, now) < GROW_PATIENCE_DAYS * 24) return { why: `${g.topic}, which it added, has not sold yet: list it, and the next one waits for its first sale` };
  }
  let best: { fact: TopicFacts; since: number; earned: bigint } | null = null;
  let parent: { fact: TopicFacts; earned: bigint } | null = null;
  for (const f of facts) {
    if (!f.built) continue;
    const since = Math.max(0, f.sold - (state.grow_marks[f.topic] ?? 0));
    const earned = BigInt(since) * f.charge;
    if (!best || earned > best.earned) best = { fact: f, since, earned };
    if (since >= GROW_MIN_SALES && earned >= config.perRun && (!parent || earned > parent.earned)) parent = { fact: f, earned };
  }
  if (parent) return { parent: parent.fact };
  if (!best) return { why: 'no topic is on sale yet' };
  return { why: `no topic has earned a new one yet: ${best.fact.topic} is closest, with ${best.since} sale${best.since === 1 ? '' : 's'} worth ${usdcString(best.earned)} of ${usdcString(config.perRun)} USDC since it last grew (it takes ${GROW_MIN_SALES} or more)` };
}

/**
 * The routes a topic of this kit with no words takes in a use (v3.3.1): the first `sources` the machine
 * may call, as its own build picks them. An addition never takes one of these. Empty when every topic
 * in that use has words.
 */
export function wordlessTakes(items: unknown, opts: { use: string; network: string; perSource: bigint; never: ReadonlySet<string>; sources: number; topics: readonly MachineTopic[] }): Set<string> {
  if (!opts.topics.some((t) => t.use === opts.use && t.match.length === 0)) return new Set();
  return new Set(pickRoutes(items, { network: opts.network, perSource: opts.perSource, never: opts.never, max: Math.max(1, opts.sources) }).map((p) => p.url));
}

/** Whether a run is under way now (v3.3.1): the one that started last still holds the machine. */
export const runUnderWay = (state: Pick<MachineState, 'running_until'>, now: Date): boolean => state.running_until !== null && now.getTime() < Date.parse(state.running_until);

/** Words that say nothing about what a route sells. */
const PLAIN = new Set(['api', 'v1', 'v2', 'v3', 'v4', 'x402', 'paid', 'free', 'get', 'json', 'data', 'info', 'list', 'all', 'the', 'and', 'for', 'latest', 'public', 'index', 'agent', 'agents', 'echo', 'ping', 'time', 'health', 'status', 'hello', 'test', 'version', 'uptime',
  'now', 'new', 'live', 'today', 'daily', 'hourly', 'current', 'realtime', 'feed', 'stream', 'query', 'search', 'check', 'lookup', 'fetch', 'read', 'view', 'full', 'lite', 'pro', 'basic', 'premium', 'demo', 'sample', 'default', 'main', 'home',
  'tick', 'scan', 'scanner', 'stats', 'history', 'summary', 'report', 'overview', 'detail', 'details']);
/** Words a seller's path must not put into the name of a topic of YOURS (v3.3.1): a pitch is not a topic. */
const LOADED = new Set(['buy', 'sell', 'pump', 'dump', 'moon', 'airdrop', 'giveaway', 'win', 'winner', 'bonus', 'casino', 'bet', 'bets', 'betting', 'gamble', 'profit', 'profits', 'guaranteed', 'rich', 'scam', 'porn', 'sex', 'xxx', 'nsfw']);

/**
 * The topic to add in `use` (v3.3), from the routes list alone. It reads the routes the machine may
 * call that tell more than the time and that no topic of this kit in that use takes yet (by their
 * words; a topic with no words takes the first routes of the list, and those are left out too, here
 * and when the addition is built; and `avoid`, the words of additions you removed), and takes ONE
 * WORD of their paths.
 *
 * Which word (v3.3.1; a seller writes its own paths and its facilitator reports its own payer counts,
 * so neither decides alone): first the word the most sellers share, counted by recipient, so one
 * seller cannot outvote two. Then the word whose routes report the most payers over 30 days, each
 * route believed only up to GROW_PAYERS_PER_SEEN times the payers the origin itself has seen pay that
 * seller (GROW_PAYERS_UNSEEN for a seller it has seen none for). Then the word on more routes, the
 * one listed first, the one that comes first in its path, the alphabet.
 *
 * A word is 3 to 24 letters or digits that says something: not "api" or "v1", not a number, not the
 * use's own name, not a pitch ("buy", "win"). The topic is named after the use and that one word
 * ("market-data-funding"); a word found on one route only may keep the word that follows it there
 * ("market-data-open-interest"): two words at most, never a phrase of a seller's. It asks for a
 * single word as a whole word.
 * `avoid` in the answer is what its bundle must never take. Null when there is nothing new. Pure.
 */
export function nextTopic(items: unknown, opts: { use: string; network: string; perSource: bigint; never: ReadonlySet<string>; sources: number; topics: readonly MachineTopic[]; avoid?: readonly string[]; names: ReadonlySet<string> }): (MachineTopic & { avoid: string[] }) | null {
  if (!USE.test(opts.use)) return null;
  const here = opts.topics.filter((t) => t.use === opts.use);
  const used = [...new Set([...here.flatMap((t) => t.match), ...(opts.avoid ?? [])])];
  // A topic with no words takes the first routes of the list: those are taken too (v3.3.1).
  const taken = wordlessTakes(items, { ...opts, topics: here });
  const avoid = used.slice(-60);
  const own = new Set(pathWords(opts.use));
  const says = (word: string): boolean => word.length >= 3 && word.length <= 24 && !/^\d+$/.test(word) && !PLAIN.has(word) && !LOADED.has(word) && !own.has(word);
  const found = new Map<string, { sellers: Set<string>; routes: number; payers: number; first: number; at: number; pair: string | null }>();
  let n = 0;
  for (const r of Array.isArray(items) ? items : []) {
    const e = callable(r, opts);
    if (!e || TRIVIAL.test(e.path) || taken.has(e.url.href) || avoid.some((w) => e.path.includes(w))) continue;
    const first = n++;
    const believed = Math.min(e.payers, e.seen > 0 ? e.seen * GROW_PAYERS_PER_SEEN : GROW_PAYERS_UNSEEN);
    const inPath = pathWords(e.path);
    for (const word of new Set(inPath)) {
      if (!says(word) || used.some((w) => w.includes(word))) continue;
      // The word after it, when the path joins the two with a hyphen and it says something too ("open-interest").
      const after = inPath[inPath.indexOf(word) + 1];
      const pair = after !== undefined && says(after) && e.path.includes(`${word}-${after}`) && !used.some((w) => w.includes(after)) ? `${word}-${after}` : null;
      const f = found.get(word) ?? { sellers: new Set<string>(), routes: 0, payers: 0, first, at: inPath.indexOf(word), pair };
      f.sellers.add(e.payTo);
      f.routes += 1;
      f.payers += believed;
      found.set(word, f);
    }
  }
  const prefix = opts.use.replace(/_/g, '-');
  const ranked = [...found]
    .map(([word, f]) => ({ word, ...f }))
    .sort((x, y) => y.sellers.size - x.sellers.size || y.payers - x.payers || y.routes - x.routes || x.first - y.first || x.at - y.at || (x.word < y.word ? -1 : 1));
  for (const c of ranked) {
    // A word on one route only may keep the word that follows it there: two words at most, never a phrase.
    for (const word of c.routes === 1 && c.pair !== null && c.pair.length <= 24 ? [c.pair, c.word] : [c.word]) {
      const topic = `${prefix}-${word}`;
      if (TOPIC.test(topic) && !opts.names.has(topic)) return { topic, use: opts.use, match: [word], avoid };
    }
  }
  return null;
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
   * from the origin's owner route with this token. Never logged or stored.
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

/** What the origin said about a use: its routes, and (v3.2) the market view of that use when it sent one. */
interface RoutesAnswer {
  items: unknown;
  /** The origin's market view of the use (who sells it, what a call typically costs), when it sent one. */
  market: Record<string, unknown> | null;
  as_of: string | null;
  /** Why there is no fresh answer, for the run's note: "HTTP 402", "no answer", "an answer that could not be read". Null when there is one. */
  why: string | null;
}

/**
 * The routes for a use: asked from the origin, free (v3.2: the machine never pays that site; `kit=`
 * names this request as a kit's, which has its own free allowance there), else the last answer kept.
 */
async function routesFor(deps: MachineDeps, use: string): Promise<RoutesAnswer> {
  const query = `use=${encodeURIComponent(use)}&budget=${usdcString(deps.config.perSource)}&limit=50&kit=${encodeURIComponent(KIT_VERSION)}`;
  let why: string | null = null;
  try {
    const res = deps.originToken
      ? await deps.fetch(`${deps.origin}/owner/machine/routes?${query}`, { method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${deps.originToken}` }, redirect: 'manual', signal: AbortSignal.timeout(20_000) })
      : await deps.fetch(`${deps.origin}/api/v1/pathways/routes?${query}`, { method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    if (res.status === 200) {
      const json: unknown = JSON.parse(await res.text());
      if (isObj(json) && Array.isArray(json.items)) {
        const market = isObj(json.market) ? json.market : null;
        const as_of = typeof json.as_of === 'string' ? json.as_of : null;
        await deps.store.put(routesKey(use), JSON.stringify({ fetched_at: deps.now.toISOString(), items: json.items, market, as_of }), { expirationTtl: ROUTES_TTL_SECONDS });
        return { items: json.items, market, as_of, why: null };
      }
      why = 'an answer that could not be read';
    } else {
      why = `HTTP ${res.status}`;
    }
  } catch {
    why = 'no answer';
  }
  let kept: unknown = null;
  try {
    kept = await deps.store.get(routesKey(use), 'json');
  } catch {
    // An unreadable kept answer is no answer.
  }
  if (isObj(kept) && typeof kept.fetched_at === 'string' && hoursBetween(kept.fetched_at, deps.now) <= ROUTES_FRESH_HOURS) {
    return { items: kept.items, market: isObj(kept.market) ? kept.market : null, as_of: typeof kept.as_of === 'string' ? kept.as_of : null, why };
  }
  return { items: [], market: null, as_of: null, why };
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
  // v3.3.1: a run that is still under way holds the machine. Two runs writing their records over each
  // other could lose one's, and a topic would be paid for again with no sale behind it.
  if (runUnderWay(state, now)) return { acted: false, topic: null, bought: 0, spent: 0n, note: 'another run is still under way: this one stood down' };
  state.runs += 1;
  state.last_run_at = now.toISOString();
  state.running_until = new Date(now.getTime() + RUN_LEASE_MS).toISOString();
  // Claimed before anything else happens, so a second run starting now sees it. If this write fails, the run stops here.
  await store.put(STATE_KEY, JSON.stringify(state));
  const done = async (report: RunReport): Promise<RunReport> => {
    state.running_until = null;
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
  if (!config.topics.length && !state.grown.length) return idle('no MACHINE_TOPICS set');

  // v3.3.1: an addition gets ONE build that pays. One whose build paid and gave nothing to sell (or
  // that died half way, which is recorded as a paid try before anything is signed) is dropped here and
  // never added again: so an addition costs one run at most, and the next waits for new sales.
  for (const g of [...state.grown]) {
    const rec = state.topics[g.topic];
    if (rec && rec.built_at === null && rec.fails >= 1 && !config.topics.some((t) => t.topic === g.topic) && pruneGrown(state, g.topic)) {
      state.grow_note = `dropped ${g.topic}: its one build paid and gave nothing to sell`;
    }
  }
  // The first topic that is due, in the order you listed them, then the ones the machine added (v3.3).
  const topics = allTopics(config, state);
  const yours: string[] = [];
  const facts: TopicFacts[] = [];
  const firstDue = async () => {
    for (const t of topics) {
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
      facts.push({ topic: t.topic, use: t.use, built: have.value !== null && typeof before?.built_at === 'string', sold: count, charge });
      if (due(before, now, count - (before?.reads_at_build ?? 0), charge, config.refreshHours).due) return { ...t, count, storedCharge };
    }
    return null;
  };
  let chosen: (MachineTopic & { count: number; storedCharge: string | undefined }) | null = await firstDue();
  const never = new Set([...deps.ownWallets.map((w) => w.toLowerCase()), address, FEE_TO.toLowerCase()]);
  let looked: RoutesAnswer | null = null;
  let added: string | null = null;
  if (!chosen) {
    // Nothing of what it has is due: has a topic's sales paid for a new one (v3.3)? Decided from the
    // sales it counted and the routes list alone; nothing is signed here.
    const nothing = yours.length ? `nothing is due; left alone because you uploaded them yourself: ${yours.join(', ')}` : 'nothing is due';
    // v3.3.1: only sales made since the machine built a topic count towards growing. A topic it built
    // before it kept this count (a kit that was upgraded) starts counting here, at what it has sold so far.
    for (const f of facts) if (f.built && !Object.hasOwn(state.grow_marks, f.topic)) state.grow_marks[f.topic] = f.sold;
    const grow = growthParent({ config, state, facts, now });
    if ('why' in grow) {
      state.grow_note = grow.why;
      return idle(nothing);
    }
    looked = await routesFor(deps, grow.parent.use);
    const answered = Array.isArray(looked.items) && looked.items.length > 0;
    // One look a day, found or not. A list that gave no answer at all is not a look: the next run asks again.
    if (answered) state.grew_at = now.toISOString();
    const names = new Set([...topics.map((t) => t.topic), ...Object.keys(state.topics), ...state.grow_skip]);
    let child: (MachineTopic & { avoid: string[] }) | null = null;
    for (let i = 0; i < 4 && !child; i++) {
      const next = nextTopic(looked.items, { use: grow.parent.use, network: deps.chain.network, perSource: config.perSource, never, sources: config.sources, topics, avoid: state.grow_avoid, names });
      if (!next) break;
      // A name something is already stored under (a bundle you uploaded) is yours: the next word, then.
      if ((await store.getWithMetadata(next.topic)).value !== null) names.add(next.topic);
      else child = next;
    }
    if (!child) {
      state.grow_note = answered
        ? `${grow.parent.topic} has earned a new topic, but the ${grow.parent.use} routes hold nothing this kit does not sell yet; it looks again in a day`
        : `${grow.parent.topic} has earned a new topic, but the routes list gave ${looked.why ?? 'nothing'}; the next run asks again`;
      return idle(`${nothing}; ${state.grow_note}`);
    }
    state.grown.push({ ...child, parent: grow.parent.topic, at: now.toISOString() });
    state.grow_marks[grow.parent.topic] = grow.parent.sold;
    state.grow_note = `added ${child.topic}: ${grow.parent.topic}'s sales paid for it`;
    added = child.topic;
    chosen = { topic: child.topic, use: child.use, match: child.match, count: (await readCount(store, child.topic)).count, storedCharge: undefined };
  }
  const building = chosen;

  const signer = signerFor(secret, balance, config.perRun, address);
  const started = signer.remaining;
  const buyDeps: BuyDeps = { fetch: deps.fetch, signer, chain: deps.chain, now: deps.clock, random32: deps.random32 };
  const was = state.topics[building.topic];
  // A topic the machine added itself keeps to what it was added as: no route another topic's words take, none that only tells the time.
  const itsOwn = config.topics.some((t) => t.topic === building.topic) ? undefined : state.grown.find((g) => g.topic === building.topic);
  // Written BEFORE anything is signed: if this run dies half way (a seller that hangs, a platform
  // limit, a failed write later), the topic still carries a failed try that cost the whole run limit,
  // so it waits RETRY_HOURS and its sales must cover that much more. If this write fails, nothing is signed.
  state.topics[building.topic] = {
    built_at: was?.built_at ?? null,
    tried_at: now.toISOString(),
    cost_units: (BigInt(was?.cost_units ?? '0') + started).toString(),
    fails: (was?.fails ?? 0) + 1,
    sources: was?.sources ?? 0,
    reads_at_build: was?.reads_at_build ?? 0,
  };
  state.last_note = `building ${building.topic}`;
  await store.put(STATE_KEY, JSON.stringify(state));
  /**
   * A failed attempt. One that signed nothing cannot drain the wallet: it owes nothing and is not
   * one of the MAX_FIRST_FAILS. When the routes list gave no answer at all (`noAnswer`: the origin was
   * down or asked for money), the topic is left as it was and the next run asks again. When the list
   * answered and nothing in it could be called for this topic, it is a try, and waits RETRY_HOURS
   * like any other, so the next run goes on to the next topic (v3.3.1: before, such a topic was asked
   * for again at every run, and no topic after it was ever built).
   * One that paid is a failed try: it waits RETRY_HOURS, is one of the MAX_FIRST_FAILS, and what it
   * spent is added to what the topic's sales must cover before the next refresh.
   */
  const failed = (spent: bigint, noAnswer = false): void => {
    if (spent === 0n && noAnswer) {
      state.topics = Object.fromEntries(Object.entries(state.topics).filter(([name]) => name !== building.topic));
      if (was) state.topics[building.topic] = was;
      return;
    }
    if (spent === 0n) {
      state.topics[building.topic] = {
        built_at: was?.built_at ?? null,
        tried_at: now.toISOString(),
        cost_units: was?.cost_units ?? '0',
        fails: was?.fails ?? 0,
        sources: was?.sources ?? 0,
        reads_at_build: was?.reads_at_build ?? 0,
      };
      return;
    }
    // An addition's one build paid and gave nothing to sell: it is dropped, and never added again.
    if (itsOwn && !was?.built_at && pruneGrown(state, building.topic)) {
      state.grow_note = `dropped ${building.topic}: its one build paid ${usdcString(spent)} USDC and gave nothing to sell`;
      return;
    }
    state.topics[building.topic] = {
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

  // A topic added in this run is built from the routes answer that named it.
  const routes = looked ?? (await routesFor(deps, building.use));
  const picks = pickRoutes(routes.items, {
    network: deps.chain.network, perSource: config.perSource, never, max: config.sources, match: building.match,
    ...(itsOwn ? { avoid: itsOwn.avoid, noTrivial: true, whole: true, skip: wordlessTakes(routes.items, { use: building.use, network: deps.chain.network, perSource: config.perSource, never, sources: config.sources, topics }) } : {}),
  });
  if (!picks.length) {
    const spent = settle();
    // Say which it was: the routes list gave no answer at all, or it answered and nothing in it fits this topic.
    const empty = !Array.isArray(routes.items) || routes.items.length === 0;
    failed(spent, empty && Boolean(routes.why));
    return done({ acted: true, topic: building.topic, bought: 0, spent, note: `no route to call for ${building.use} right now${empty && routes.why ? ` (the routes list gave ${routes.why})` : ''}` });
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
    return done({ acted: true, topic: building.topic, bought: 0, spent, note: `no seller answered for ${building.topic}` });
  }
  // The market context for this use (who sells it and what a call typically costs): what the routes
  // answer carried, at no cost (v3.2). A routes answer without one leaves the bundle without it.
  const context: Record<string, unknown> | null = routes.market ? { from: new URL(deps.origin).host, as_of: routes.as_of, market: routes.market } : null;
  const spent = settle();

  const bundle = (list: Record<string, unknown>[]) =>
    JSON.stringify({
      kind: 'machine-bundle',
      topic: building.topic,
      use: building.use,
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
    return done({ acted: true, topic: building.topic, bought: sources.length, spent, note: `the answers for ${building.topic} were too large to sell as one bundle` });
  }
  await store.put(building.topic, text, {
    metadata: { updated_at: now.toISOString(), reads_at_upload: building.count, ...(building.storedCharge !== undefined ? { price_usdc: building.storedCharge } : {}), machine: true },
  });
  state.topics[building.topic] = { built_at: now.toISOString(), tried_at: now.toISOString(), cost_units: spent.toString(), fails: 0, sources: kept.length, reads_at_build: building.count };
  // v3.3.1: growing counts a topic's sales from its first machine build on, never what was sold under its name before.
  if (!Object.hasOwn(state.grow_marks, building.topic)) state.grow_marks[building.topic] = building.count;
  return done({ acted: true, topic: building.topic, bought: kept.length, spent, note: `${added ? 'added and ' : ''}built ${building.topic} from ${kept.length} source${kept.length === 1 ? '' : 's'} for ${usdcString(spent)} USDC` });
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
    // v3.3.1: until when a run under way holds the machine; null when none is.
    run_under_way_until: state.running_until,
    last_note: state.last_note,
    spent_usdc_total: usdc(state.spent_units_total),
    received_usdc_total: usdc(state.received_units_total),
    limits: { per_source_usdc: usdcString(config.perSource), per_run_usdc: usdcString(config.perRun), sources_per_bundle: config.sources, refresh_hours: config.refreshHours },
    refill: { one_sale_in: config.refillOneIn, until_usdc: usdcString(config.refillBelow), largest_sale_usdc: usdcString(REFILL_MAX_CHARGE_UNITS) },
    // v3.2: the machine never pays makememoneynomistakes.ai. Both stay in the answer, false, for readers written for v3.0 and v3.1.
    pays_for_routes: false,
    pays_for_context: false,
    topics: allTopics(config, state).map((t) => {
      const s = state.topics[t.topic];
      const from = config.topics.some((y) => y.topic === t.topic) ? undefined : state.grown.find((g) => g.topic === t.topic)?.parent;
      return {
        topic: t.topic, use: t.use, match: t.match, built_at: s?.built_at ?? null, tried_at: s?.tried_at ?? null, to_cover_usdc: s ? usdc(s.cost_units) : null, failed_in_a_row: s?.fails ?? 0, sources: s?.sources ?? 0,
        // v3.3: a topic the machine added itself names the topic whose sales paid for it.
        ...(from !== undefined ? { added_by_sales_of: from } : {}),
      };
    }),
    // v3.3, grow when paid: how many topics it may add and has added, when it last looked, and why it did or did not.
    growth: {
      may_add: config.growMax,
      added: state.grown.length,
      after: `${GROW_MIN_SALES} or more sales of one topic since it last grew, worth at least ${usdcString(config.perRun)} USDC`,
      looked_at: state.grew_at,
      note: state.grow_note,
    },
    rules: 'Never signs while holding more than 1 USDC. Refreshes a topic only after its own sales covered the last refresh. Adds a topic only after one topic\'s sales paid for it. Pays only LEGIT sellers listed by makememoneynomistakes.ai, never another sell kit, never its owner.',
  };
}
