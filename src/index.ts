// x402 resell worker (sell kit v3): sells bundles over x402, paid to YOUR wallet (PAY_TO).
// As deployed it is receive-only: it holds no wallet and signs nothing. Your agent pays for the
// inputs elsewhere (for example in an Open Commerce Pathways session, signing in its own wallet),
// turns them into a bundle and uploads it here; buyers pay you per read. You deploy it, you keep
// the income.
// v3 (2026-12-21), optional: give it a machine wallet and the Worker runs by itself (README, step 9;
// src/machine.ts). It then holds ONE key, yours, for a wallet that never signs while it holds more
// than 1 USDC: it pays LEGIT sellers for a bundle's sources on a cron, refreshes a topic only after
// its own sales covered the last refresh, and takes one sale in a few into that wallet until it is
// topped up. Without a wallet none of that code runs.
// v3.1: the wallet can be made without a terminal, at GET /machine/setup (src/setup-page.ts): the key
// is made here and kept sealed in your own KV namespace under your SETUP_TOKEN secret
// (src/keystore.ts). A MACHINE_KEY secret, made by `npm run machine-key`, still works and wins when
// both exist. The upload token opens none of it.
// v3.2 (2026-12-22): fewer things to set up. NETWORK = "auto" goes live on Base by itself once your CDP
// key is set; UPLOAD_TOKEN is optional (a kit without one sells what its machine builds); the setup page
// tests your CDP key and takes your own paying wallets; and the machine never pays makememoneynomistakes.ai:
// the one read in twenty is all that site gets.
// v2 (2026-11-02): one read in twenty is paid to makememoneynomistakes.ai instead of you (the 5% fee;
// 0% for wallets grandfathered before the effective date), the kit registers itself so your wallet
// gets a Pathways ledger and a results row, and DISPLAY_NAME labels that row. README, "The fee".
import { Hono, type Context, type Next } from 'hono';
import { cors } from 'hono/cors';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { bazaarResourceServerExtension, declareDiscoveryExtension } from '@x402/extensions/bazaar';
import { createFacilitatorConfig } from '@coinbase/x402';
import { ALLOW_HEADERS, ALLOW_METHODS, allowedOrigins, allowOrigin, EXPOSE_HEADERS, keepCors, UPLOAD_ALLOW_HEADERS, UPLOAD_ALLOW_METHODS } from './cors';
import { DEFAULT_MMNM_ORIGIN, FEE_TO, type FeeTerms, feeTerms, isFeeRead, KIT_VERSION, register } from './fee';
import { countSale, readCount, salesSince } from './sales';
import { atomic, topicPrice, topicPriceParam, usdcString } from './price';
import { addressRecord, CONFIG_KEY, GROW_KEY, loadRecord, MADE_PREFIX, openKey, OWN_KEY, parseOwnWallets, readRecord, savedGrowMax, savedOwnWallets, savedTopics, sealKey, usableSecret, walletOnRecord, WALLET_KEY } from './keystore';
import { GROW_MAX_LIMIT, GROW_MIN_SALES, isRefillRead, loadState, machineConfig, machineStatus, parseTopics, pruneGrown, runUnderWay, REFILL_MAX_CHARGE_UNITS, runMachine, STATE_KEY, usdcBalance, USES, wantsRefill } from './machine';
import { signedRecipient } from './pay';
import { setupPage } from './setup-page';
import { CAP_UNITS, CHAINS, newKey, toHex } from './wallet';

interface Env {
  BUNDLES: KVNamespace; // your bundles, one key per topic (and the kit's own counters and cached terms)
  PAY_TO: string; // your receiving wallet (public address)
  PRICE_USDC: string; // what one bundle read costs unless the topic has its own (?usdc= on upload, README step 3), e.g. "0.02"
  NETWORK: string; // "auto" (v3.2): Base, real money, once your CDP key is set, Base Sepolia until then. Or name one: "eip155:8453" (Base), "eip155:84532" (Base Sepolia)
  DESCRIPTION: string; // one plain line for the Bazaar listing
  FACILITATOR_URL?: string; // testnet default: https://x402.org/facilitator
  CDP_API_KEY_ID?: string; // secret, Base mainnet only: your own CDP key
  CDP_API_KEY_SECRET?: string; // secret, Base mainnet only
  NETWORK_AUTO?: string; // never set this: the Worker sets it for itself when NETWORK is "auto" (the setup page says so)
  UPLOAD_TOKEN?: string; // secret, optional (v3.2): a long random string only your agent knows, for uploads. Without it uploads are off.
  CORS_ORIGINS?: string; // optional: comma-separated web origins whose pages may buy (browser wallets)
  DEFAULT_TOPIC?: string; // optional: the topic a bare GET /bundle serves (each bundle is also sold at /bundle/<topic>; README, step 5)
  OWN_WALLETS?: string; // optional: your own paying wallets, comma-separated; their reads are never counted as sales (README, step 7)
  DISPLAY_NAME?: string; // optional: up to 24 characters; labels your row on makememoneynomistakes.ai/results (never an address)
  MMNM_ORIGIN?: string; // optional: where the kit reads its fee terms and registers; the default is makememoneynomistakes.ai
  // v3, all optional: the machine (README, step 9). Without a machine wallet none of it runs.
  SETUP_TOKEN?: string; // secret: 32+ random characters that open /machine/setup and seal the wallet it makes. Not the upload token: never hand it to an agent.
  MACHINE_KEY?: string; // secret, terminal setup only: the machine wallet's own key (npm run machine-key). The setup page keeps a sealed key in KV instead.
  MACHINE_TOPICS?: string; // "topic:use" or "topic:use:word|word", comma-separated, e.g. "x402-market-pulse:market_data:pulse|trending" (topics saved on the setup page win)
  MAX_SOURCE_USDC?: string; // the most one source may cost (default 0.02)
  MAX_RUN_USDC?: string; // the most one run may spend in all (default 0.10)
  MACHINE_SOURCES?: string; // sources per bundle (default 3)
  REFRESH_HOURS?: string; // a sold topic is refreshed at most this often (default 24)
  REFILL_ONE_IN?: string; // one sale in this many goes to the machine wallet while it is low (default 4; "0" = never)
  REFILL_BELOW_USDC?: string; // refills stop once the wallet would hold more than this (default and most: 0.50)
  GROW_MAX_TOPICS?: string; // v3.3: how many topics the machine may add by itself once sales paid for them (default 3, at most 12, "0" = never); the setup page's number wins
  RPC_URL?: string; // where the wallet's USDC balance is read (default: public RPCs, asked in turn)
  MMNM_TOKEN?: string; // secret; leave unset. Only a kit run by makememoneynomistakes.ai itself has one: its routes come from that site's owner route.
}

interface BundleMeta {
  updated_at: string;
  reads_at_upload?: number; // the topic's sales count when it was uploaded: "sales since" counts from here
  price_usdc?: string; // v2.2: the topic's own cost per read, from ?usdc= on upload; absent = PRICE_USDC
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TOPIC = /^[a-z0-9-]{1,64}$/;
const MAX_BUNDLE_BYTES = 100_000;
// Every payer echoes a route's description back inside its payment, and the CDP facilitator refuses
// the whole payment when that text passes about 510 characters (measured 2026-11-02: 500 passed, 511
// did not), so a long DESCRIPTION silently fails every sale. A route adds " This route serves the
// <topic> bundle." (at most 95 characters) to it, so the configured line stops at 400.
// Not exported: the Workers runtime reads every named export of this file as an entrypoint and
// refuses to start on one that is not a handler (`wrangler dev` failed on it).
const DESCRIPTION_MAX = 400;

/** A problem with this kit's own settings: its message says what to change, and is safe to show to anyone. */
class KitError extends Error {}

/**
 * One part of a CDP key that could be real. The deploy page may hand over an empty value or a
 * placeholder for a key you do not have yet: anything under 16 characters is no key.
 */
const keyPart = (v: string | undefined): string | null => (typeof v === 'string' && v.trim().length >= 16 ? v.trim() : null);
const hasCdpKey = (env: Env): boolean => keyPart(env.CDP_API_KEY_ID) !== null && keyPart(env.CDP_API_KEY_SECRET) !== null;

/**
 * NETWORK = "auto" (v3.2, the default): Base, real money, once both parts of your CDP key are set;
 * Base Sepolia, test money, until then. So adding the key is all it takes to go live. A NETWORK you
 * name yourself is used as it is.
 */
function withNetwork(env: Env): Env {
  const named = typeof env.NETWORK === 'string' ? env.NETWORK.trim() : '';
  if (named !== '' && named.toLowerCase() !== 'auto') return env;
  return { ...env, NETWORK: hasCdpKey(env) ? 'eip155:8453' : 'eip155:84532', NETWORK_AUTO: '1' };
}

/** Checks the config; throws with a readable reason so a bad deploy fails loud. */
function readConfig(env: Env): bigint {
  if (typeof env.PAY_TO !== 'string' || !ADDRESS.test(env.PAY_TO) || /^0x0{40}$/.test(env.PAY_TO)) throw new KitError('PAY_TO must be your 0x wallet address');
  if (env.PAY_TO.toLowerCase() === FEE_TO.toLowerCase()) throw new KitError('PAY_TO must be your own wallet, not the fee address');
  if (env.NETWORK !== 'eip155:8453' && env.NETWORK !== 'eip155:84532') {
    throw new KitError('NETWORK must be auto, eip155:8453 (Base) or eip155:84532 (Base Sepolia)');
  }
  const charge = atomic(env.PRICE_USDC);
  if (!charge) throw new KitError('PRICE_USDC must be a positive decimal like "0.02"');
  if (typeof env.DESCRIPTION !== 'string' || !env.DESCRIPTION.trim()) throw new KitError('DESCRIPTION must be one plain line');
  if (env.DESCRIPTION.length > DESCRIPTION_MAX) {
    throw new KitError(`DESCRIPTION is ${env.DESCRIPTION.length} characters; keep it at most ${DESCRIPTION_MAX}: payers echo it back and the facilitator refuses a longer one, so every sale would fail`);
  }
  return charge;
}

const mmnmOrigin = (env: Env) => (env.MMNM_ORIGIN && /^https:\/\/[^/]+$/.test(env.MMNM_ORIGIN) ? env.MMNM_ORIGIN : DEFAULT_MMNM_ORIGIN);
/** The hosted page a topic's first read can be paid from in a browser (README, step 5): app.<the site>. It needs CORS_ORIGINS to name it. */
const listPage = (env: Env) => mmnmOrigin(env).replace('https://', 'https://app.');
/** DISPLAY_NAME as makememoneynomistakes.ai will accept it: 1 to 24 letters, digits, spaces and . _ ' -, not an address. */
const displayName = (env: Env): string | null => {
  const name = (env.DISPLAY_NAME ?? '').replace(/\s+/g, ' ').trim();
  return /^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,23}$/u.test(name) && !/^0x/i.test(name) ? name : null;
};

function facilitator(env: Env): HTTPFacilitatorClient {
  if (env.NETWORK === 'eip155:8453') {
    const id = keyPart(env.CDP_API_KEY_ID);
    const secret = keyPart(env.CDP_API_KEY_SECRET);
    if (id === null || secret === null) throw new KitError('Base mainnet needs your CDP_API_KEY_ID and CDP_API_KEY_SECRET as Worker secrets');
    return new HTTPFacilitatorClient(createFacilitatorConfig(id, secret));
  }
  return new HTTPFacilitatorClient({ url: env.FACILITATOR_URL || 'https://x402.org/facilitator' });
}

/**
 * Whether the CDP facilitator takes this kit's key (v3.2): the same question the paywall asks before
 * its first sale, asked on the setup page so a bad key is found there and not by a buyer. Null: the
 * key works. A string: why not, with the key's own text taken out. Asked at most once a minute per
 * isolate and key; never asked on Base Sepolia, whose facilitator needs no key.
 */
let keyChecked: { at: number; id: string; why: string | null; tried: boolean } | null = null;
async function cdpKeyProblem(env: Env): Promise<{ why: string | null; tried: boolean }> {
  const id = keyPart(env.CDP_API_KEY_ID) ?? '';
  const now = Date.now();
  if (keyChecked && keyChecked.id === id && now - keyChecked.at < 60_000) return { why: keyChecked.why, tried: keyChecked.tried };
  let why: string | null = null;
  // v3.3.1: "it works" is said only when Coinbase was really asked. A client with no such call was not tried.
  let tried = false;
  try {
    // The client's own call for what the facilitator supports: it carries the key, so a refused key fails here.
    const client = facilitator(env) as unknown as { getSupported?: () => Promise<unknown> };
    if (typeof client.getSupported === 'function') {
      tried = true;
      await Promise.race([
        client.getSupported(),
        new Promise((_, no) => setTimeout(() => no(new Error('Coinbase did not answer within 12 seconds. Reload to ask again.')), 12_000)),
      ]);
    }
  } catch (e) {
    let text = e instanceof Error && e.message ? e.message : 'the facilitator refused it';
    for (const part of [keyPart(env.CDP_API_KEY_SECRET), keyPart(env.CDP_API_KEY_ID)]) if (part) text = text.split(part).join('[your key]');
    why = text.replace(/\s+/g, ' ').slice(0, 300);
  }
  keyChecked = { at: now, id, why, tried };
  return { why, tried };
}

/** Constant-time comparison for the upload token. */
function sameToken(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * The gate on uploads, /stats and taking a topic off sale. UPLOAD_TOKEN is optional since v3.2: a kit
 * without one (32 or more characters) sells only what its machine builds, and these routes say so
 * before any token is compared, so no request can pass on a token that is not there.
 */
const uploadsOn = (env: Env): boolean => typeof env.UPLOAD_TOKEN === 'string' && env.UPLOAD_TOKEN.length >= 32;
function uploadGate(c: Context<App>): Response | null {
  const token = c.env.UPLOAD_TOKEN;
  if (!uploadsOn(c.env) || token === undefined) {
    return c.json({ error: 'Uploads are off on this kit: it has no UPLOAD_TOKEN secret. To upload bundles yourself, add one (32 or more random characters): Cloudflare dashboard > your Worker > Settings > Variables and Secrets.' }, 503);
  }
  if (!sameToken(c.req.header('Authorization') ?? '', `Bearer ${token}`)) return c.json({ error: 'unauthorized' }, 401);
  return null;
}

/**
 * The machine wallet's public address (v3), from the record this Worker keeps in KV (src/keystore.ts):
 * read at most once a minute per isolate, accepted only with the tag its own secret makes (SETUP_TOKEN
 * for a sealed wallet, MACHINE_KEY for a terminal one), and never worked out from the key here, so a
 * sale costs no curve arithmetic. Null means no machine: no wallet yet, or (a MACHINE_KEY kit) no
 * tick has written the record for the key it holds now.
 */
let knownWallet: { at: number; address: string | null } | null = null;
async function machineOf(env: Env): Promise<{ address: string } | null> {
  if (!CHAINS[env.NETWORK]) return null;
  const now = Date.now();
  if (!knownWallet || now - knownWallet.at > 60_000) {
    knownWallet = { at: now, address: (await walletOnRecord(env, await loadRecord(env.BUNDLES)))?.address ?? null };
  }
  return knownWallet.address ? { address: knownWallet.address } : null;
}

/**
 * The machine's settings. Topics saved on the setup page win over the MACHINE_TOPICS variable, and so
 * does the number of topics it may add by itself (v3.3) over GROW_MAX_TOPICS (both read at most once
 * a minute per isolate). If what was saved cannot be read this throws: nobody falls back to the
 * variable's list or number by accident.
 */
let knownTopics: { at: number; text: string | null; grow: number | null } | null = null;
async function machineCfg(env: Env) {
  const now = Date.now();
  if (!knownTopics || now - knownTopics.at > 60_000) knownTopics = { at: now, text: await savedTopics(env.BUNDLES), grow: await savedGrowMax(env.BUNDLES, GROW_MAX_LIMIT) };
  return machineConfig({
    ...env,
    ...(knownTopics.text !== null ? { MACHINE_TOPICS: knownTopics.text } : {}),
    ...(knownTopics.grow !== null ? { GROW_MAX_TOPICS: String(knownTopics.grow) } : {}),
  });
}

/**
 * Your own paying wallets: the OWN_WALLETS variable plus the ones saved on the setup page (v3.2; read
 * at most once a minute per isolate). Their reads are never counted as sales and the machine never
 * pays them. If the saved list cannot be read, the variable's alone is used: a sale never waits on it.
 */
let knownOwn: { at: number; list: string[] } | null = null;
async function ownWallets(env: Env): Promise<string[]> {
  const now = Date.now();
  if (!knownOwn || now - knownOwn.at > 60_000) {
    try {
      knownOwn = { at: now, list: await savedOwnWallets(env.BUNDLES) };
    } catch {
      knownOwn = { at: now - 50_000, list: knownOwn?.list ?? [] }; // asked again in ten seconds
    }
  }
  const named = (env.OWN_WALLETS ?? '').split(',').map((w) => w.trim()).filter(Boolean);
  return [...new Set([...named, ...knownOwn.list])];
}
/** Where the wallet's balance is read: your RPC_URL alone when you set one, else public RPCs that answer a Worker, asked in turn. */
const rpcOf = (env: Env): readonly string[] => {
  const own = (env.RPC_URL ?? '').trim();
  return /^https:\/\/\S+$/.test(own) ? [own] : CHAINS[env.NETWORK]!.rpcUrls;
};

/**
 * The machine wallet's USDC as the chain reports it (kept for a few seconds per isolate), or null when
 * there is no clean answer. Refills are decided from this, never from a stored number, and null always
 * means no refill: the sale is paid to you as usual.
 */
let lastBalance: { at: number; address: string; units: bigint } | null = null;
async function machineBalance(env: Env, address: string): Promise<bigint | null> {
  try {
    const now = Date.now();
    if (!lastBalance || lastBalance.address !== address || now - lastBalance.at > 10_000) {
      lastBalance = { at: now, address, units: await usdcBalance((input, init) => fetch(input, init), rpcOf(env), CHAINS[env.NETWORK]!.asset, address) };
    }
    return lastBalance.units;
  } catch {
    return null;
  }
}

type App = { Bindings: Env };
const app = new Hono<App>();

/**
 * The topic a /bundle request reads: ?topic=, else DEFAULT_TOPIC. The x402 Bazaar lists /bundle by
 * its bare path (query dropped) and only if that path answers 402 unpaid, so without a default
 * topic it answers 404 and the Worker can't be listed.
 */
const topicOf = (c: { req: { query(name: string): string | undefined }; env: Env }) => c.req.query('topic') ?? c.env.DEFAULT_TOPIC ?? '';

// One paywall per paid route and recipient, built on its first request from the Worker's env (env is
// only known per request) and kept for the isolate's life: `GET /bundle` (the ?topic= form, or
// DEFAULT_TOPIC) and one `GET /bundle/<topic>` per bundle, each in two forms: paid to you, and (one
// read in twenty, when the terms say your wallet pays the fee) paid to FEE_TO. The Bazaar lists a
// route by its bare path, query dropped, so `/bundle?topic=x` is never its own listing; `/bundle/x`
// lists each bundle on its own, with its own description, and that is what README step 5 pays for.
// v3.3.2: each paywall has its OWN resource server; never share one. A paywall that starts empties its
// server's record of what the facilitator supports, then waits for the facilitator to say it again. On
// a shared server every other route answered buyers with an error during that wait, and went on doing
// so if the facilitator failed to answer. It costs nothing: each paywall asked the facilitator anyway.
const paywalls = new Map<string, ReturnType<typeof paymentMiddleware>>();

function paywallFor(env: Env, route: 'GET /bundle' | `GET /bundle/${string}`, topic: string, payTo: string, charge: bigint): ReturnType<typeof paymentMiddleware> {
  // v2.2: the price is part of the key: a topic's own price, and the ?topic= form serves topics at different prices.
  const key = `${route}|${topic}|${charge}|${payTo.toLowerCase()}`;
  const have = paywalls.get(key);
  if (have) return have;
  readConfig(env);
  const server = new x402ResourceServer(facilitator(env))
    .register(env.NETWORK as `${string}:${string}`, new ExactEvmScheme())
    .registerExtension(bazaarResourceServerExtension);
  const byQuery = route === 'GET /bundle';
  const made = paymentMiddleware(
    {
      [route]: {
        accepts: {
          scheme: 'exact',
          price: `$${Number(charge) / 1e6}`,
          network: env.NETWORK as `${string}:${string}`,
          payTo,
        },
        description: byQuery ? env.DESCRIPTION : `${env.DESCRIPTION} This route serves the ${topic} bundle.`,
        mimeType: 'application/json',
        extensions: {
          ...declareDiscoveryExtension({
            // The ?topic= form names the topic as a query parameter (optional: without it, /bundle
            // serves DEFAULT_TOPIC); a per-bundle path takes no input.
            input: byQuery ? { topic } : {},
            inputSchema: byQuery ? { properties: { topic: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' } } } : { properties: {} },
            output: { example: { topic, updated_at: '2026-10-19T21:00:00.000Z', bundle: {} } },
          }),
        },
      },
    },
    server,
  );
  paywalls.set(key, made);
  return made;
}

// Optional: lets the web pages you list buy from a browser wallet. A page must read PAYMENT-REQUIRED
// and PAYMENT-RESPONSE and send PAYMENT-SIGNATURE. Agents and servers don't need it; unset = no CORS.
app.use('/bundle/*', async (c, next) => {
  const allowed = allowedOrigins(c.env.CORS_ORIGINS);
  if (!allowed.length) return next();
  return cors({
    origin: (origin) => allowOrigin(origin, allowed),
    allowMethods: ALLOW_METHODS.split(','),
    allowHeaders: ALLOW_HEADERS.split(','),
    exposeHeaders: EXPOSE_HEADERS.split(','),
    maxAge: 600,
  })(c, next);
});
app.use('/bundle', async (c, next) => {
  const allowed = allowedOrigins(c.env.CORS_ORIGINS);
  if (!allowed.length) return next();
  return cors({
    origin: (origin) => allowOrigin(origin, allowed),
    allowMethods: ALLOW_METHODS.split(','),
    allowHeaders: ALLOW_HEADERS.split(','),
    exposeHeaders: EXPOSE_HEADERS.split(','),
    maxAge: 600,
  })(c, next);
});

// The same origins may also read what you sell (GET /) and upload bundles from the browser (the hosted
// earn page at app.makememoneynomistakes.ai: the visitor types their own UPLOAD_TOKEN there, and it
// travels only from their browser to this Worker). Unset = no CORS, as before.
app.use('/', async (c, next) => {
  const allowed = allowedOrigins(c.env.CORS_ORIGINS);
  if (!allowed.length) return next();
  return cors({ origin: (origin) => allowOrigin(origin, allowed), allowMethods: ALLOW_METHODS.split(','), maxAge: 600 })(c, next);
});
app.use('/upload/*', async (c, next) => {
  const allowed = allowedOrigins(c.env.CORS_ORIGINS);
  if (!allowed.length) return next();
  return cors({ origin: (origin) => allowOrigin(origin, allowed), allowMethods: UPLOAD_ALLOW_METHODS.split(','), allowHeaders: UPLOAD_ALLOW_HEADERS.split(','), maxAge: 600 })(c, next);
});

/** The fee terms for your wallet (README, "The fee"): cached in KV, read from makememoneynomistakes.ai at most daily. */
const terms = (env: Env): Promise<FeeTerms> => feeTerms(env.BUNDLES, env.PAY_TO, mmnmOrigin(env));

// Free: what is on sale, so buyers (and the Bazaar) can see topics and freshness before paying. Also
// what makememoneynomistakes.ai reads when this kit registers: the wallet, the network, the version and the name.
app.get('/', async (c) => {
  const list = await c.env.BUNDLES.list<BundleMeta>();
  const fee = await terms(c.env).catch(() => null);
  // The free list never fails on a bad PRICE_USDC (the paid routes refuse it): it shows no price instead.
  const listed = atomic(c.env.PRICE_USDC ?? '');
  return c.json({
    service: 'x402 resell worker',
    kit_version: KIT_VERSION,
    display_name: displayName(c.env),
    endpoint: '/bundle/<topic>',
    endpoints: ['/bundle/<topic>', '/bundle?topic=<topic>'],
    default_topic: c.env.DEFAULT_TOPIC ?? null,
    price_usdc: c.env.PRICE_USDC,
    network: c.env.NETWORK,
    pay_to: c.env.PAY_TO,
    fee: fee ? { one_in: fee.fee_bps > 0 ? fee.one_in : 0, grandfathered: fee.grandfathered, effective_date: fee.effective_date, fee_to: fee.fee_bps > 0 ? FEE_TO : null } : null,
    topics: list.keys
      .filter((k) => TOPIC.test(k.name)) // bundles only, not the counters or cached terms
      .map((k) => ({ topic: k.name, url: `/bundle/${k.name}`, updated_at: k.metadata?.updated_at ?? null, price_usdc: listed === null ? null : usdcString(topicPrice(k.metadata?.price_usdc, listed)) })),
  });
});

// Yours only: settled sales per topic, in total and since the topic's last upload (README, step 7).
// Bearer UPLOAD_TOKEN. `npm run refresh-check` reads it.
app.get('/stats', async (c) => {
  readConfig(c.env);
  const no = uploadGate(c);
  if (no) return no;
  const list = await c.env.BUNDLES.list<BundleMeta>();
  const topics = [];
  for (const k of list.keys.filter((k) => TOPIC.test(k.name))) {
    const r = await readCount(c.env.BUNDLES, k.name);
    topics.push({
      topic: k.name,
      updated_at: k.metadata?.updated_at ?? null,
      price_usdc: usdcString(topicPrice(k.metadata?.price_usdc, readConfig(c.env))),
      reads_total: r.count,
      reads_since_update: salesSince(r.count, k.metadata?.reads_at_upload),
      fee_reads: r.fee_reads,
      last_read_at: r.last_at,
    });
  }
  c.header('Cache-Control', 'no-store');
  return c.json({ price_usdc: c.env.PRICE_USDC, kit_version: KIT_VERSION, fee: await terms(c.env).catch(() => null), topics });
});

// Free (v3): what the machine is doing, for you and for anyone checking it. Never the key.
app.get('/machine', async (c) => {
  const machine = await machineOf(c.env);
  if (!machine) return c.json({ machine: false, setup: '/machine/setup' });
  try {
    return c.json(machineStatus(await loadState(c.env.BUNDLES), await machineCfg(c.env), machine.address, CHAINS[c.env.NETWORK]!));
  } catch {
    return c.json({ error: 'the machine\'s settings could not be read just now' }, 503);
  }
});

// The setup page and its routes are served over https only (a local run aside): the setup token and
// a key shown once must never cross the network in the clear.
const local = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
async function httpsOnly(c: Context<App>, next: Next): Promise<Response | void> {
  const url = new URL(c.req.url);
  if (url.protocol === 'https:' || local(url.hostname)) return next();
  if (c.req.method === 'GET' && url.pathname === '/machine/setup') {
    url.protocol = 'https:';
    return c.redirect(url.toString(), 301);
  }
  return c.json({ error: 'use https' }, 400);
}
app.use('/machine/setup', httpsOnly);
app.use('/machine/setup/*', httpsOnly);

// Yours only (v3.1): the machine's setup, without a terminal (README, step 9). The page itself is
// public and holds nothing; every route under it takes your SETUP_TOKEN and is same-origin only.
app.get('/machine/setup', (c) => {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
  return c.html(setupPage(nonce), 200, {
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
});

/**
 * The gate on every setup route: a usable SETUP_TOKEN on the Worker, and the same one on the request.
 * The upload token does not pass: it is the one you hand an agent, and it must not be able to make,
 * replace or redirect a wallet.
 */
function refused(c: Context<App>): Response | null {
  c.header('Cache-Control', 'no-store');
  if (!usableSecret(c.env.SETUP_TOKEN)) {
    return c.json({ error: 'Add a SETUP_TOKEN secret to this Worker first: 32 or more random characters (generate them, do not type a phrase). Cloudflare dashboard > your Worker > Settings > Variables and Secrets.' }, 503);
  }
  if (!sameToken(c.req.header('Authorization') ?? '', `Bearer ${c.env.SETUP_TOKEN}`)) return c.json({ error: 'unauthorized' }, 401);
  return null;
}

/** After the wallet on record changes: the balance on file belonged to the wallet before, so it is cleared until the next run reads the new one. */
async function forgetBalance(env: Env): Promise<void> {
  const state = await loadState(env.BUNDLES);
  state.balance_units = null;
  state.balance_at = null;
  await env.BUNDLES.put(STATE_KEY, JSON.stringify(state));
}

app.get('/machine/setup/state', async (c) => {
  const no = refused(c);
  if (no) return no;
  const env = c.env;
  const chain = CHAINS[env.NETWORK];
  let stored: Awaited<ReturnType<typeof readRecord>>;
  let cfg: Awaited<ReturnType<typeof machineCfg>>;
  let saved: string | null;
  let state: Awaited<ReturnType<typeof loadState>>;
  try {
    stored = await readRecord(env.BUNDLES);
    knownTopics = null; // this page always shows what is stored now
    cfg = await machineCfg(env);
    saved = await savedTopics(env.BUNDLES);
    state = await loadState(env.BUNDLES);
  } catch {
    return c.json({ error: 'This kit\'s storage could not be read just now. Try again.' }, 503);
  }
  const wallet = await walletOnRecord(env, stored.record);
  let config: string | null = null;
  try {
    readConfig(env);
  } catch (e) {
    config = e instanceof Error ? e.message : 'the kit is not configured';
  }
  // A sealed wallet is stored but is not in use: say why, and what to name to retire it.
  const sealedAside = !wallet && !env.MACHINE_KEY && stored.present && (stored.record === null || stored.record.ct !== undefined);
  const wallet_note = env.MACHINE_KEY
    ? wallet
      ? null
      : 'This kit has a MACHINE_KEY secret. Its wallet appears here after its next run.'
    : sealedAside
      ? 'A wallet is stored here that this SETUP_TOKEN cannot open: the token changed since it was made, or its record was altered. The machine is off until you retire it and make a new one.'
      : null;
  const live = env.NETWORK === 'eip155:8453';
  const keyed = hasCdpKey(env);
  const cdp = live && keyed ? await cdpKeyProblem(env) : null;
  return c.json({
    kit_version: KIT_VERSION,
    network: env.NETWORK,
    network_auto: env.NETWORK_AUTO === '1',
    checks: {
      config,
      real_money: live,
      cdp_keys: keyed,
      // v3.2: the key is tried, not only found. null = it works (or there is none to try); a string = why the facilitator will not take it.
      cdp_error: cdp?.why ?? null,
      // v3.3.1: false = there is a key and this kit had no way to try it, so nothing is claimed about it.
      cdp_tried: cdp?.tried ?? false,
      list_cors: allowedOrigins(env.CORS_ORIGINS).includes(listPage(env)),
      uploads: uploadsOn(env),
    },
    list_page: listPage(env),
    own_wallets: await savedOwnWallets(env.BUNDLES).catch(() => []),
    own_wallets_named: (env.OWN_WALLETS ?? '').split(',').map((w) => w.trim()).filter(Boolean),
    wallet,
    can_make: !env.MACHINE_KEY, // a MACHINE_KEY kit's wallet is its secret: none is made here
    // What POST /machine/setup/wallet must be told to replace, when a wallet is stored: its address, or "unreadable".
    replace_with: env.MACHINE_KEY ? null : wallet ? wallet.address : sealedAside ? (stored.record?.address ?? 'unreadable') : null,
    wallet_note,
    topics: cfg.topics,
    topics_from: saved !== null ? 'setup' : env.MACHINE_TOPICS ? 'variable' : null,
    uses: USES,
    // v3.3, grow when paid: the number it may add (and the most that can be), the topics it added, and why it did or did not last time.
    growth: {
      may_add: cfg.growMax,
      most: GROW_MAX_LIMIT,
      after_sales: GROW_MIN_SALES,
      after_usdc: usdcString(cfg.perRun),
      added: await Promise.all(state.grown.map(async (g) => ({ topic: g.topic, use: g.use, match: g.match, paid_for_by: g.parent, at: g.at, sold: (await readCount(env.BUNDLES, g.topic)).count }))),
      looked_at: state.grew_at,
      note: state.grow_note,
    },
    status: wallet && chain ? machineStatus(state, cfg, wallet.address, chain) : null,
  });
});

// Makes the machine wallet: the key is made here, sealed under your SETUP_TOKEN and stored in your
// KV namespace. It is returned once, in this answer, only when you ask ({"show": true}); otherwise
// never. A kit that already has a wallet keeps it unless you name it ({"replace": "<its address>"}).
// Every sealed key is also kept under its own name, so replacing a wallet destroys nothing.
app.post('/machine/setup/wallet', async (c) => {
  const no = refused(c);
  if (no) return no;
  if (!CHAINS[c.env.NETWORK]) return c.json({ error: 'NETWORK must be eip155:8453 (Base) or eip155:84532 (Base Sepolia)' }, 400);
  if (c.env.MACHINE_KEY) return c.json({ error: 'This kit already has a machine wallet: its MACHINE_KEY secret. Delete that secret first if you want a wallet made here.' }, 409);
  const body: unknown = await c.req.json().catch(() => null);
  const asked = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  let stored: Awaited<ReturnType<typeof readRecord>>;
  try {
    stored = await readRecord(c.env.BUNDLES);
  } catch {
    return c.json({ error: 'This kit\'s storage could not be read just now, so nothing was changed. Try again.' }, 503);
  }
  // An address-only record is what a MACHINE_KEY that is gone left behind: no wallet. Anything else
  // that is stored is a wallet, readable or not, and is replaced only when it is named.
  const leftover = stored.record !== null && stored.record.ct === undefined;
  const inPlace = stored.present && !leftover ? (stored.record?.address ?? 'unreadable') : null;
  if (inPlace !== null && asked.replace !== inPlace) {
    return c.json({ error: `This kit already has a machine wallet. To retire it and make a new one, send {"replace": "${inPlace}"}: whatever it holds stays behind unless you kept its key.`, address: inPlace }, 409);
  }
  const made = newKey();
  const sealed = JSON.stringify(await sealKey(c.env.SETUP_TOKEN!, made.secret, made.address, new Date(), (n) => crypto.getRandomValues(new Uint8Array(n))));
  const shown = asked.show === true ? toHex(made.secret) : null;
  made.secret.fill(0);
  await c.env.BUNDLES.put(`${MADE_PREFIX}${made.address}`, sealed); // its own copy first: never overwritten
  await c.env.BUNDLES.put(WALLET_KEY, sealed);
  knownWallet = null;
  await forgetBalance(c.env);
  // Two of these at the same moment would each name a different wallet: only the one that is stored counts.
  const now = await loadRecord(c.env.BUNDLES);
  if (now?.address !== made.address) return c.json({ error: 'Another wallet was made at the same moment. Reload the page and use the address it shows.' }, 409);
  return c.json({ address: made.address, kept: 'kit', key: shown }, 201);
});

// Saves the machine's topics (the same text MACHINE_TOPICS takes). An empty list hands back to the variable.
app.put('/machine/setup/topics', async (c) => {
  const no = refused(c);
  if (no) return no;
  const body: unknown = await c.req.json().catch(() => null);
  const text = typeof body === 'object' && body !== null && typeof (body as Record<string, unknown>).topics === 'string' ? ((body as Record<string, unknown>).topics as string).trim() : null;
  if (text === null || text.length > 4000) return c.json({ error: 'send {"topics": "name:use,name:use:word|word"}' }, 400);
  const parsed = parseTopics(text);
  const asked = text.split(',').filter((e) => e.trim()).length;
  const known = new Set<string>(USES);
  if (parsed.length !== asked || parsed.some((t) => !known.has(t.use))) {
    return c.json({ error: `Each topic is name:use or name:use:word|word. A name is 1-64 of a-z, 0-9 and -, used once; a use is one of ${USES.join(', ')}; up to 6 words of 2-24 letters, digits and -; at most 20 topics.` }, 400);
  }
  if (parsed.length) {
    const canonical = parsed.map((t) => `${t.topic}:${t.use}${t.match.length ? `:${t.match.join('|')}` : ''}`).join(',');
    await c.env.BUNDLES.put(CONFIG_KEY, JSON.stringify({ v: 1, topics: canonical, saved_at: new Date().toISOString() }));
  } else {
    await c.env.BUNDLES.delete(CONFIG_KEY);
  }
  knownTopics = null;
  // The machine never writes over a bundle you uploaded yourself: say which names it will leave alone.
  const left_alone: string[] = [];
  for (const t of parsed) {
    const have = await c.env.BUNDLES.getWithMetadata<BundleMeta & { machine?: boolean }>(t.topic);
    if (have.value !== null && have.metadata?.machine !== true) left_alone.push(t.topic);
  }
  return c.json({ topics: parsed, left_alone });
});

// Saves your own paying wallets (v3.2): the wallets you pay listings or tests from. Their reads are
// never counted as sales, and the machine never pays them. They add to the OWN_WALLETS variable; an
// empty list clears what was saved here.
app.put('/machine/setup/own', async (c) => {
  const no = refused(c);
  if (no) return no;
  const body: unknown = await c.req.json().catch(() => null);
  const text = typeof body === 'object' && body !== null && typeof (body as Record<string, unknown>).wallets === 'string' ? ((body as Record<string, unknown>).wallets as string) : null;
  const wallets = text === null || text.length > 1000 ? null : parseOwnWallets(text);
  if (wallets === null) return c.json({ error: 'send {"wallets": "0x..., 0x..."}: up to 10 wallet addresses, each 0x and 40 hex characters' }, 400);
  if (wallets.length) await c.env.BUNDLES.put(OWN_KEY, JSON.stringify({ v: 1, wallets, saved_at: new Date().toISOString() }));
  else await c.env.BUNDLES.delete(OWN_KEY);
  knownOwn = null;
  return c.json({ wallets });
});

// How many topics the machine may add by itself (v3.3, grow when paid): 0 turns growing off. What it
// already added stays, and is still refreshed only when its own sales paid for that.
app.put('/machine/setup/grow', async (c) => {
  const no = refused(c);
  if (no) return no;
  const body: unknown = await c.req.json().catch(() => null);
  const max = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).max : null;
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 0 || max > GROW_MAX_LIMIT) return c.json({ error: `send {"max": 0 to ${GROW_MAX_LIMIT}}: how many topics the machine may add by itself; 0 turns growing off` }, 400);
  await c.env.BUNDLES.put(GROW_KEY, JSON.stringify({ v: 1, max, saved_at: new Date().toISOString() }));
  knownTopics = null;
  return c.json({ may_add: max });
});

// Removes a topic the machine added by itself (v3.3): it is forgotten, never added again, and its
// bundle is taken off sale. Only topics the machine added: yours are edited in the list above them.
// The count of what it sold stays. A check, not a lock: do not press it while a run is under way.
app.post('/machine/setup/prune', async (c) => {
  const no = refused(c);
  if (no) return no;
  const body: unknown = await c.req.json().catch(() => null);
  const topic = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).topic : null;
  if (typeof topic !== 'string' || !TOPIC.test(topic)) return c.json({ error: 'send {"topic": "<the name of a topic the machine added>"}' }, 400);
  const state = await loadState(c.env.BUNDLES);
  if (!state.grown.some((g) => g.topic === topic)) return c.json({ error: `The machine did not add a topic named ${topic}. Topics of your own are removed in the list of what it builds.` }, 404);
  // v3.3.1: a run writes its records when it ends, and would write this removal away. Wait for it.
  if (runUnderWay(state, new Date())) return c.json({ error: 'The machine is in the middle of a run. Press Remove again in a minute.' }, 409);
  pruneGrown(state, topic);
  await c.env.BUNDLES.put(STATE_KEY, JSON.stringify(state));
  // Its bundle goes off sale too, unless something of yours is stored under that name.
  const have = await c.env.BUNDLES.getWithMetadata<BundleMeta & { machine?: boolean }>(topic);
  const off_sale = have.value !== null && have.metadata?.machine === true;
  if (off_sale) await c.env.BUNDLES.delete(topic);
  return c.json({ removed: topic, off_sale });
});

// One run now, by the same rules as the hourly one (it builds only what is due). A run that started
// less than a minute ago, by this button or by the clock, makes this one stand down.
app.post('/machine/setup/run', async (c) => {
  const no = refused(c);
  if (no) return no;
  const run = tick(c.env);
  c.executionCtx.waitUntil(run); // it finishes even if you close the page
  return c.json({ note: await run });
});

// Yours only: your agent uploads a bundle it assembled. Bearer UPLOAD_TOKEN.
app.put('/upload/:topic', async (c) => {
  readConfig(c.env);
  const no = uploadGate(c);
  if (no) return no;
  const topic = c.req.param('topic');
  if (!TOPIC.test(topic)) return c.json({ error: 'topic: 1-64 of a-z, 0-9 and -' }, 400);
  const text = await c.req.text();
  if (new TextEncoder().encode(text).length > MAX_BUNDLE_BYTES) return c.json({ error: `at most ${MAX_BUNDLE_BYTES} bytes` }, 413);
  try {
    JSON.parse(text);
  } catch {
    return c.json({ error: 'the bundle must be JSON' }, 400);
  }
  // v2.2: ?usdc= gives the topic its own cost per read (at most $10); without it the topic keeps the one it had.
  const priceParam = c.req.query('usdc');
  const ownPrice = topicPriceParam(priceParam);
  if (priceParam !== undefined && ownPrice === null) return c.json({ error: 'usdc: a USDC amount above 0 and at most 10, like 0.25' }, 400);
  const before = await c.env.BUNDLES.getWithMetadata<BundleMeta>(topic);
  const keep = ownPrice ?? (before.metadata?.price_usdc !== undefined ? topicPriceParam(before.metadata.price_usdc) : null);
  const updated_at = new Date().toISOString();
  // Remember the sales count at this upload: "sales since the last refresh" counts from here.
  const meta: BundleMeta = { updated_at, reads_at_upload: (await readCount(c.env.BUNDLES, topic)).count, ...(keep !== null ? { price_usdc: usdcString(keep) } : {}) };
  await c.env.BUNDLES.put(topic, text, { metadata: meta });
  // A kit with something to sell tells makememoneynomistakes.ai where it lives (at most weekly), in the background.
  c.executionCtx.waitUntil(register(c.env.BUNDLES, new URL(c.req.url).origin, mmnmOrigin(c.env)));
  return c.json({ topic, updated_at, bytes: text.length, price_usdc: usdcString(topicPrice(meta.price_usdc, readConfig(c.env))) });
});

// Yours only (v2.1): take a topic off sale. Bearer UPLOAD_TOKEN. A topic nobody outside buys only costs
// you a stale listing; `npm run refresh-check` names them (README, step 8). Its sales count stays: the
// one-in-20 fee is decided from it, so a topic deleted and uploaded again carries on where it was.
app.delete('/upload/:topic', async (c) => {
  readConfig(c.env);
  const no = uploadGate(c);
  if (no) return no;
  const topic = c.req.param('topic');
  if (!TOPIC.test(topic)) return c.json({ error: 'topic: 1-64 of a-z, 0-9 and -' }, 400);
  if ((await c.env.BUNDLES.get(topic)) === null) return c.json({ error: 'unknown topic' }, 404);
  await c.env.BUNDLES.delete(topic);
  return c.json({ topic, deleted: true });
});

/** The paywall for one request: 404 before payment for a missing or unknown topic, so nobody pays for nothing. */
async function paid(c: Context<App>, next: Next, topic: string, route: 'GET /bundle' | `GET /bundle/${string}`): Promise<Response | void> {
  const found = TOPIC.test(topic) ? await c.env.BUNDLES.getWithMetadata<BundleMeta>(topic) : null;
  if (!found || found.value === null) {
    return c.json({ error: 'unknown topic; GET / lists them' }, 404);
  }
  const charge = topicPrice(found.metadata?.price_usdc, readConfig(c.env));
  // The fee (v2): when the terms say this wallet pays, one read in twenty of each topic is paid to
  // makememoneynomistakes.ai instead of you. Decided from the topic's settled count before this read.
  const fee = await terms(c.env);
  const sold = (await readCount(c.env.BUNDLES, topic)).count;
  const feeRead = isFeeRead(sold, fee);
  // The refill (v3): while the machine wallet is low, one small sale in a few is paid straight into it
  // by the buyer, at the same cost to them. Never a fee read, never a sale above 0.05 USDC, and offered
  // only while the chain says the wallet would still hold at most half its cap afterwards. A request
  // that already carries a payment is judged by who that payment was signed for (a buyer who was
  // offered a refill is not refused because another sale landed first), and still refused as a
  // refill if the chain says it would take the wallet past its 1 USDC cap.
  const machine = await machineOf(c.env);
  const cfg = machine ? await machineCfg(c.env).catch(() => null) : null; // settings that cannot be read: no refill, the sale goes on
  let refillRead = false;
  if (!feeRead && machine && cfg && cfg.topics.length > 0 && cfg.refillOneIn > 0 && charge <= REFILL_MAX_CHARGE_UNITS) {
    const signedFor = signedRecipient(c.req.header('PAYMENT-SIGNATURE') ?? c.req.header('X-PAYMENT'));
    if (signedFor !== null ? signedFor === machine.address : isRefillRead(sold, cfg.refillOneIn)) {
      // A refill names the wallet as it is stored NOW, not as this isolate remembered it for the last
      // minute: a wallet that was just retired must not be paid.
      const stored = await walletOnRecord(c.env, await loadRecord(c.env.BUNDLES));
      if (stored?.address === machine.address) {
        const held = await machineBalance(c.env, machine.address);
        refillRead = held !== null && (signedFor !== null ? held + charge <= CAP_UNITS : wantsRefill(held, charge, cfg.refillBelow));
      } else {
        knownWallet = null;
      }
    }
  }
  const paywall = paywallFor(c.env, route, topic, feeRead ? FEE_TO : refillRead && machine ? machine.address : c.env.PAY_TO, charge);
  // A paywall that cannot start (a CDP key the facilitator refuses, a facilitator that is down) answers
  // an unpaid request with a bare server error, or throws. Nobody was charged: say so, and where the
  // owner looks. A request that carries a payment is left exactly as the paywall answered it.
  const unpaid = c.req.header('PAYMENT-SIGNATURE') === undefined && c.req.header('X-PAYMENT') === undefined;
  let threw = false;
  try {
    const res = await paywall(c, next);
    if (res && !c.finalized) c.res = res; // what Hono does with a returned Response
  } catch (e) {
    if (!unpaid) throw e;
    console.error(e);
    threw = true;
  }
  if (unpaid && (threw || c.res.status >= 500)) {
    c.res = c.json({ error: 'This kit cannot take payments right now, so nothing was charged. Its owner can see why at /machine/setup on this Worker.' }, 503);
  }
  // A failed settlement is answered with a fresh Response that carries none of the headers set
  // above (src/cors.ts): put the allowed origin back, or a browser buyer sees "Failed to fetch".
  keepCors(c.res.headers, c.req.header('Origin'), allowedOrigins(c.env.CORS_ORIGINS));
  // Count the sale only once it settled: a 200 carrying the facilitator's receipt.
  const receipt = c.res.headers.get('PAYMENT-RESPONSE');
  if (c.res.status === 200 && receipt) {
    // v3.3.1: a read your own receiving wallet paid for is yours too: it is no sale, so it refreshes and grows nothing.
    c.executionCtx.waitUntil(ownWallets(c.env).then((own) => countSale(c.env.BUNDLES, topic, receipt, [c.env.PAY_TO, ...own].join(','), new Date(), feeRead)));
    c.executionCtx.waitUntil(register(c.env.BUNDLES, new URL(c.req.url).origin, mmnmOrigin(c.env)));
  }
}

/** Runs only after the buyer's payment verified; the payment settles only on this 200. */
async function serve(c: Context<App>, topic: string): Promise<Response> {
  const hit = await c.env.BUNDLES.getWithMetadata<BundleMeta>(topic);
  if (hit.value === null) return c.json({ error: 'unknown topic; you were not charged' }, 404);
  return c.json({ topic, updated_at: hit.metadata?.updated_at ?? null, bundle: JSON.parse(hit.value) });
}

// One path per bundle: what the Bazaar lists (README, step 5).
app.use('/bundle/:topic', (c, next) => paid(c, next, c.req.param('topic'), `GET /bundle/${c.req.param('topic')}`));
app.get('/bundle/:topic', (c) => serve(c, c.req.param('topic')));

// The ?topic= form (no topic means DEFAULT_TOPIC, when you set one).
app.use('/bundle', (c, next) => paid(c, next, topicOf(c), 'GET /bundle'));
app.get('/bundle', (c) => serve(c, topicOf(c)));

/**
 * One tick of the machine (v3): nothing without a machine wallet. The key is the MACHINE_KEY secret
 * when there is one, else the key sealed in KV by the setup page, opened for this run only. Returns
 * (and logs) what happened, never the key.
 */
async function tick(env: Env): Promise<string> {
  const chain = CHAINS[env.NETWORK];
  if (!chain) return 'no machine on this network';
  let note: string;
  try {
    const { record } = await readRecord(env.BUNDLES);
    const onRecord = await walletOnRecord(env, record);
    let keyHex: string;
    if (env.MACHINE_KEY) {
      keyHex = env.MACHINE_KEY;
    } else if (record?.ct !== undefined && onRecord && usableSecret(env.SETUP_TOKEN)) {
      keyHex = toHex(await openKey(env.SETUP_TOKEN, record));
    } else {
      const why = record?.ct !== undefined ? 'the machine wallet stored here cannot be opened with this SETUP_TOKEN: the machine is off' : 'no machine wallet';
      if (record) console.log(`machine: ${why}`);
      return why;
    }
    const report = await runMachine({
      store: env.BUNDLES,
      fetch: (input, init) => fetch(input, init),
      now: new Date(),
      clock: () => new Date(),
      keyHex,
      // The key must be the key of the wallet on record, when there is one: a sealed key always has
      // one; a MACHINE_KEY has one once a tick has written it, below.
      ...(onRecord ? { expectAddress: onRecord.address } : {}),
      chain,
      rpcUrl: rpcOf(env),
      ownWallets: [env.PAY_TO, ...(await ownWallets(env))],
      origin: mmnmOrigin(env),
      ...(env.MMNM_TOKEN?.trim() ? { originToken: env.MMNM_TOKEN.trim() } : {}),
      config: await machineCfg(env),
      defaultCharge: readConfig(env),
      random32: () => crypto.getRandomValues(new Uint8Array(32)),
    });
    // A MACHINE_KEY wallet's address is written down, tagged with that key, so sales and GET /machine
    // never derive it. A sealed record it displaces stays under its own name (MADE_PREFIX).
    if (env.MACHINE_KEY && report.wallet && onRecord?.address !== report.wallet) {
      await env.BUNDLES.put(WALLET_KEY, JSON.stringify(await addressRecord(env.MACHINE_KEY, report.wallet, new Date())));
      knownWallet = null;
    }
    note = report.note;
    console.log(`machine: ${note}`);
  } catch (e) {
    note = `the run stopped: ${e instanceof Error ? e.message : 'unknown error'}`;
    console.error(`machine: ${note}`);
  }
  return note;
}

// A problem with the kit's own settings is answered in words (they say what to change, and hold no
// secret); anything else is logged and answered plainly, never with a blank page.
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: err instanceof KitError ? err.message : 'This kit hit an error and could not answer. Its owner can check /machine/setup on this Worker.' }, 500);
});

// Every request and every tick sees the network already settled (NETWORK = "auto", above).
export default {
  fetch: (request: Request, env: Env, ctx: Parameters<typeof app.fetch>[2]) => app.fetch(request, withNetwork(env), ctx),
  scheduled: (_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) => ctx.waitUntil(tick(withNetwork(env))),
};
