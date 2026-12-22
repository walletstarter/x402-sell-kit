// Sell kit v3: the paying side of x402 v2 "exact" (EIP-3009), for the machine's own purchases
// (src/machine.ts). Every requirement a seller sends is checked against what was listed for that
// URL before anything is signed: the network, real USDC, the listed recipient, at most the listed
// cost and at most what the run may still spend. No Hono and no x402 package here, so it can be
// tested alone.

import type { Authorization, Chain, Signer } from './wallet';

/** One entry of a 402's `accepts`, exactly as the server sent it (echoed back unmodified as `accepted`). */
export type Requirement = Record<string, unknown> & {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
};

export interface PaymentRequired {
  x402Version: 2;
  resource?: unknown;
  accepts: Requirement[];
  /** The 402's extensions (e.g. `bazaar`), echoed back unchanged: a facilitator lists a route from them. */
  extensions?: Record<string, unknown>;
}

/** What was listed for a URL: who is paid (lowercase) and the most one call may cost (USDC units). */
export interface Listing {
  payTo: string;
  amount: bigint;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ADDR = /^0x[0-9a-fA-F]{40}$/;
/** The longest an authorization the machine signs stays valid, whatever the server allows. */
export const MAX_VALID_SECONDS = 300;
/** The most of one answer that is read and kept. */
export const MAX_ANSWER_BYTES = 200_000;
const TIMEOUT_MS = 20_000;

export function encodeHeader(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function decodeHeader(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(value), (ch) => ch.charCodeAt(0))));
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/** The 402's payment terms: the v2 header, else a v2 JSON body. Null when it isn't an x402 v2 402. */
export function readPaymentRequired(headers: Headers, body: string): PaymentRequired | null {
  let pr: unknown = decodeHeader(headers.get('PAYMENT-REQUIRED'));
  if (!pr) {
    try {
      pr = JSON.parse(body);
    } catch {
      return null;
    }
  }
  if (!isObj(pr) || pr.x402Version !== 2 || !Array.isArray(pr.accepts)) return null;
  return { x402Version: 2, resource: pr.resource, accepts: pr.accepts.filter(isObj) as Requirement[], ...(isObj(pr.extensions) ? { extensions: pr.extensions } : {}) };
}

/**
 * The one requirement the machine may sign, or why none: exact, this kit's network, real USDC, the
 * recipient that was listed for this URL, at most the listed cost and at most `maxUnits`.
 */
export function choose(pr: PaymentRequired, listing: Listing, maxUnits: bigint, chain: Chain): { ok: true; req: Requirement } | { ok: false; reason: string } {
  const reasons = new Set<string>();
  for (const r of pr.accepts) {
    if (r.scheme !== 'exact' || r.network !== chain.network) {
      reasons.add(`no exact option on ${chain.network}`);
      continue;
    }
    if (typeof r.asset !== 'string' || r.asset.toLowerCase() !== chain.asset.toLowerCase()) {
      reasons.add('asset is not USDC');
      continue;
    }
    if (typeof r.payTo !== 'string' || !ADDR.test(r.payTo)) {
      reasons.add('recipient is not an address');
      continue;
    }
    if (r.payTo.toLowerCase() !== listing.payTo) {
      reasons.add('recipient is not the one listed for this URL');
      continue;
    }
    if (typeof r.amount !== 'string' || !/^[1-9]\d{0,20}$/.test(r.amount)) {
      reasons.add('amount is not a positive whole number of units');
      continue;
    }
    const amount = BigInt(r.amount);
    if (amount > listing.amount) {
      reasons.add('asks more than the listed cost');
      continue;
    }
    if (amount > maxUnits) {
      reasons.add('asks more than this run may still spend');
      continue;
    }
    if (typeof r.maxTimeoutSeconds !== 'number' || !Number.isInteger(r.maxTimeoutSeconds) || r.maxTimeoutSeconds < 10) {
      reasons.add('maxTimeoutSeconds is missing or under 10 s');
      continue;
    }
    if (r.extra !== undefined && (!isObj(r.extra) || r.extra.name !== chain.name || r.extra.version !== chain.version)) {
      reasons.add('extra names a token domain other than USDC');
      continue;
    }
    if (isObj(r.extra) && r.extra.assetTransferMethod !== undefined && r.extra.assetTransferMethod !== 'eip3009') {
      reasons.add('asks for a transfer method other than EIP-3009');
      continue;
    }
    return { ok: true, req: r };
  }
  return { ok: false, reason: [...reasons].join('; ') || 'no payment options' };
}

/** A fresh EIP-3009 authorization for `req` from `from`. `nonce` is 32 random bytes as hex. */
export function authorization(req: Requirement, from: string, nowSeconds: number, nonce: string): Authorization {
  if (!ADDR.test(from)) throw new Error('from must be an address');
  if (!/^0x[0-9a-f]{64}$/i.test(nonce)) throw new Error('nonce must be 32 bytes of hex');
  return {
    from,
    to: req.payTo,
    value: req.amount,
    validAfter: String(nowSeconds - 600),
    validBefore: String(nowSeconds + Math.min(req.maxTimeoutSeconds, MAX_VALID_SECONDS)),
    nonce,
  };
}

/** The PAYMENT-SIGNATURE value: the server's own requirement, resource and extensions echoed back, with the signed authorization. */
export function paymentSignature(pr: PaymentRequired, req: Requirement, auth: Authorization, signature: string): string {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error('signature must be 65 bytes of hex');
  return encodeHeader({
    x402Version: 2,
    ...(pr.resource === undefined ? {} : { resource: pr.resource }),
    accepted: req,
    payload: { signature, authorization: auth },
    ...(pr.extensions === undefined ? {} : { extensions: pr.extensions }),
  });
}

export interface BuyDeps {
  fetch: typeof fetch;
  signer: Signer;
  chain: Chain;
  /** The time now, asked at each signature: a slow run must not sign an authorization that is already about to expire. */
  now: () => Date;
  /** 32 fresh random bytes. */
  random32: () => Uint8Array;
}

export interface Bought {
  ok: boolean;
  /** USDC units signed away for this call (0 when the answer was free or nothing was signed). A signed
   *  payment counts as spent even when the seller then failed: it may still settle until it expires. */
  paid: bigint;
  status: number;
  body: string;
  /** The settlement the seller reported, when it sent a readable receipt. Never trusted alone. */
  tx: string | null;
  reason: string | null;
}

const hex = (b: Uint8Array) => `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
const fail = (status: number, reason: string, paid = 0n): Bought => ({ ok: false, paid, status, body: '', tx: null, reason });

/**
 * An answer's text, read as it arrives and never past MAX_ANSWER_BYTES: a seller cannot make the Worker
 * hold a body of any size. An answer that is too large is no answer (''). Throws when the body breaks off.
 */
async function text(res: Response): Promise<string> {
  if (Number(res.headers.get('content-length') ?? '0') > MAX_ANSWER_BYTES) {
    await res.body?.cancel();
    return '';
  }
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel();
      return '';
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(all);
}

/**
 * Who a buyer's payment header pays, lowercase, or null when there is none or it cannot be read: the
 * v2 PAYMENT-SIGNATURE (`accepted.payTo`), else the signed authorization's `to`. Read only to tell
 * which of this kit's own recipients a paid request was signed for; never trusted for anything else.
 */
export function signedRecipient(header: string | null | undefined): string | null {
  const v = decodeHeader(header ?? null);
  if (!v) return null;
  const accepted = isObj(v.accepted) ? v.accepted.payTo : undefined;
  const auth = isObj(v.payload) && isObj(v.payload.authorization) ? v.payload.authorization.to : undefined;
  const to = typeof accepted === 'string' ? accepted : typeof auth === 'string' ? auth : null;
  return to !== null && ADDR.test(to) ? to.toLowerCase() : null;
}

/**
 * One call to `url`: free when it answers 200, else pay its x402 v2 402 once and call again. Redirects
 * are never followed (a payment header goes only to the URL that was listed), and only GET is sent.
 */
export async function buy(deps: BuyDeps, url: string, listing: Listing): Promise<Bought> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return fail(0, 'not a URL');
  }
  if (target.protocol !== 'https:') return fail(0, 'not https');
  const request = (headers: Record<string, string>) =>
    deps.fetch(target.href, { method: 'GET', headers: { accept: 'application/json', ...headers }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  let first: Response;
  let terms: string;
  try {
    first = await request({});
    if (first.status === 200) return { ok: true, paid: 0n, status: 200, body: await text(first), tx: null, reason: null };
    if (first.status !== 402) return fail(first.status, `answered ${first.status}`);
    terms = await text(first);
  } catch {
    return fail(0, 'no answer');
  }
  const pr = readPaymentRequired(first.headers, terms);
  if (!pr) return fail(402, 'its 402 is not x402 v2');
  const picked = choose(pr, listing, deps.signer.remaining, deps.chain);
  if (!picked.ok) return fail(402, picked.reason);
  const auth = authorization(picked.req, deps.signer.address, Math.floor(deps.now().getTime() / 1000), hex(deps.random32()));
  const signed = deps.signer.sign(auth, deps.chain);
  if (!signed.ok) return fail(402, signed.reason);
  // From here the payment is signed: whatever goes wrong, it counts as spent (it may still settle until it expires).
  const paid = BigInt(auth.value);
  try {
    const second = await request({ 'PAYMENT-SIGNATURE': paymentSignature(pr, picked.req, auth, signed.signature) });
    if (second.status !== 200) return fail(second.status, `answered ${second.status} to the paid call`, paid);
    const receipt = decodeHeader(second.headers.get('PAYMENT-RESPONSE') ?? second.headers.get('X-PAYMENT-RESPONSE'));
    const tx = receipt && typeof receipt.transaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(receipt.transaction) ? receipt.transaction : null;
    return { ok: true, paid, status: 200, body: await text(second), tx, reason: null };
  } catch {
    return fail(0, 'no readable answer to the paid call', paid);
  }
}
