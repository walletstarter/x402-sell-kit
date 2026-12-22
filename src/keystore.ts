// Sell kit v3.1: the machine wallet without a terminal (README, step 9; GET /machine/setup).
// The Worker makes the key itself and keeps it SEALED in your own KV namespace: AES-256-GCM under a
// key derived from your SETUP_TOKEN secret. Whoever can read the namespace but does not have that
// secret gets nothing; change SETUP_TOKEN and the wallet can no longer be opened (make a new one).
// SETUP_TOKEN is its own secret, not the upload token you hand your agent: the upload token can
// change bundles and nothing here.
// A kit set up from a terminal keeps its key in the MACHINE_KEY secret instead and stores no key
// here: only the wallet's public address, tagged with that key, so a sale never has to work it out
// and a record left behind by a key that is gone is worth nothing.
// Everything here is WebCrypto: no curve arithmetic, so it costs a sale next to nothing.

/** The one record in use: the wallet's address, a tag that proves who wrote it, and (setup-page wallets) the sealed key. */
export const WALLET_KEY = 'machine:wallet';
/** Every sealed key made here is also kept under its own name, never overwritten: replacing a wallet destroys nothing. */
export const MADE_PREFIX = 'machine:wallet:made:';
/** Topics chosen on the setup page (they win over the MACHINE_TOPICS variable). */
export const CONFIG_KEY = 'machine:config';
/** Your own paying wallets, saved on the setup page (v3.2): their reads are never counted as sales, and the machine never pays them. Added to the OWN_WALLETS variable. */
export const OWN_KEY = 'machine:own-wallets';
/** How many topics the machine may add by itself, as chosen on the setup page (v3.3). It wins over the GROW_MAX_TOPICS variable. */
export const GROW_KEY = 'machine:grow';

export interface WalletRecord {
  v: 1;
  /** The wallet's public address, lowercase. */
  address: string;
  /** HMAC of the address: under SETUP_TOKEN for a sealed wallet, under MACHINE_KEY for a terminal one. */
  tag: string;
  made_at: string;
  /** Setup-page wallets only: the sealed key. Absent when the key is the MACHINE_KEY secret. */
  salt?: string;
  iv?: string;
  ct?: string;
}

export interface KeyStore {
  get(key: string, type: 'json'): Promise<unknown>;
  put(key: string, value: string): Promise<void>;
}

/** The two secrets a wallet can rest on. A kit uses one of them: MACHINE_KEY wins. */
export interface WalletSecrets {
  SETUP_TOKEN?: string;
  MACHINE_KEY?: string;
}

const enc = new TextEncoder();
const HEX = /^(?:[0-9a-f]{2})+$/;
const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (s: string): Uint8Array => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const TAG_SALT = enc.encode('x402-resell-worker machine wallet');
/** Bytes as a plain ArrayBuffer: what WebCrypto takes under every TypeScript library version. */
const buf = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

/**
 * Whether a secret is fit to seal a key under: 32+ characters with at least 12 different ones. A
 * sealed record is an offline test for guesses of it, so a typed word repeated to length will not do.
 */
export function usableSecret(secret: string | undefined): secret is string {
  return typeof secret === 'string' && secret.length >= 32 && new Set(secret).size >= 12;
}

// Two kinds of tag, never interchangeable: one made with SETUP_TOKEN for a sealed wallet, one made
// with MACHINE_KEY for a terminal wallet.
const tagInfo = (kind: 'sealed' | 'secret'): string => (kind === 'sealed' ? 'address tag v1' : 'machine-key address tag v1');

async function derived(secret: string, salt: Uint8Array, info: string, kind: 'seal' | 'tag'): Promise<CryptoKey> {
  // SETUP_TOKEN, which a person chooses, must pass usableSecret. A MACHINE_KEY is 32 random bytes already.
  if (info === tagInfo('secret') ? secret.length < 32 : !usableSecret(secret)) throw new Error('the secret must be 32+ random characters');
  const material = await crypto.subtle.importKey('raw', buf(enc.encode(secret)), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(enc.encode(info)) },
    material,
    kind === 'seal' ? { name: 'AES-GCM', length: 256 } : { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    kind === 'seal' ? ['encrypt', 'decrypt'] : ['sign', 'verify'],
  );
}

const tagText = (address: string): Uint8Array => enc.encode(`machine wallet address v1:${address.toLowerCase()}`);

async function tagOf(secret: string, kind: 'sealed' | 'secret', address: string): Promise<string> {
  const key = await derived(secret, TAG_SALT, tagInfo(kind), 'tag');
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, buf(tagText(address)))));
}

async function tagHolds(secret: string | undefined, kind: 'sealed' | 'secret', record: WalletRecord): Promise<boolean> {
  if (typeof secret !== 'string') return false;
  try {
    const key = await derived(secret, TAG_SALT, tagInfo(kind), 'tag');
    return await crypto.subtle.verify('HMAC', key, buf(unhex(record.tag)), buf(tagText(record.address)));
  } catch {
    return false;
  }
}

/** A stored record, shape-checked. Anything else is no record. */
export function parseRecord(v: unknown): WalletRecord | null {
  if (!isObj(v) || v.v !== 1) return null;
  const { address, tag, made_at, salt, iv, ct } = v;
  if (typeof address !== 'string' || !/^0x[0-9a-f]{40}$/.test(address)) return null;
  if (typeof tag !== 'string' || !/^[0-9a-f]{64}$/.test(tag)) return null;
  const sealed = salt !== undefined || iv !== undefined || ct !== undefined;
  if (sealed) {
    if (typeof salt !== 'string' || !/^[0-9a-f]{32}$/.test(salt)) return null;
    if (typeof iv !== 'string' || !/^[0-9a-f]{24}$/.test(iv)) return null;
    if (typeof ct !== 'string' || !HEX.test(ct) || ct.length !== 96) return null; // 32 bytes + the 16-byte GCM tag
  }
  return {
    v: 1,
    address,
    tag,
    made_at: typeof made_at === 'string' ? made_at : '',
    ...(sealed ? { salt: salt as string, iv: iv as string, ct: ct as string } : {}),
  };
}

/**
 * The wallet this kit is using, from its record, or null. One rule for every reader (a sale, GET
 * /machine, the setup page, the tick):
 * - with a MACHINE_KEY secret, only an address-only record tagged with THAT key counts (a sealed
 *   record is ignored: the secret wins; a record that a deleted or replaced key left behind is ignored);
 * - without one, only a sealed record tagged with SETUP_TOKEN counts.
 */
export async function walletOnRecord(secrets: WalletSecrets, record: WalletRecord | null): Promise<{ address: string; kept: 'kit' | 'secret' } | null> {
  if (!record) return null;
  if (secrets.MACHINE_KEY) {
    if (record.ct !== undefined) return null;
    return (await tagHolds(secrets.MACHINE_KEY.trim(), 'secret', record)) ? { address: record.address, kept: 'secret' } : null;
  }
  if (record.ct === undefined) return null;
  return (await tagHolds(secrets.SETUP_TOKEN, 'sealed', record)) ? { address: record.address, kept: 'kit' } : null;
}

/** A record for a wallet whose key is the MACHINE_KEY secret: its address, tagged with that key. No key is stored. */
export async function addressRecord(machineKey: string, address: string, now: Date): Promise<WalletRecord> {
  const lower = address.toLowerCase();
  return { v: 1, address: lower, tag: await tagOf(machineKey.trim(), 'secret', lower), made_at: now.toISOString() };
}

/** Seals a 32-byte key for a wallet at `address`. The address is bound into the seal: it cannot be swapped. */
export async function sealKey(setupToken: string, secret: Uint8Array, address: string, now: Date, random: (n: number) => Uint8Array): Promise<WalletRecord> {
  if (secret.length !== 32) throw new Error('the key must be 32 bytes');
  const lower = address.toLowerCase();
  const salt = random(16);
  const iv = random(12);
  const key = await derived(setupToken, salt, 'machine wallet seal v1', 'seal');
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: buf(iv), additionalData: buf(tagText(lower)) }, key, buf(secret)));
  return { v: 1, address: lower, tag: await tagOf(setupToken, 'sealed', lower), made_at: now.toISOString(), salt: hex(salt), iv: hex(iv), ct: hex(ct) };
}

/** The sealed key, opened. Throws (never with the key or the token in the message) when it cannot be. */
export async function openKey(setupToken: string, record: WalletRecord): Promise<Uint8Array> {
  if (!record.salt || !record.iv || !record.ct) throw new Error('this wallet has no sealed key here');
  try {
    const key = await derived(setupToken, unhex(record.salt), 'machine wallet seal v1', 'seal');
    const out = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf(unhex(record.iv)), additionalData: buf(tagText(record.address)) }, key, buf(unhex(record.ct))));
    if (out.length !== 32) throw new Error('wrong length');
    return out;
  } catch {
    throw new Error('the machine wallet cannot be opened: SETUP_TOKEN changed since it was made, or its record was altered');
  }
}

/** The record for readers that must never fail a sale: a read error or a malformed record is no wallet. */
export async function loadRecord(store: KeyStore): Promise<WalletRecord | null> {
  try {
    return parseRecord(await store.get(WALLET_KEY, 'json'));
  } catch {
    return null;
  }
}

/**
 * The record for the paths that WRITE it: a read error is thrown, never taken for "no wallet", and
 * `present` says something is stored even when it cannot be read as a record.
 */
export async function readRecord(store: KeyStore): Promise<{ record: WalletRecord | null; present: boolean }> {
  const raw = await store.get(WALLET_KEY, 'json');
  return { record: parseRecord(raw), present: raw !== null && raw !== undefined };
}

/**
 * Topics saved from the setup page, as the same "topic:use:word|word" text MACHINE_TOPICS takes; null
 * when none were saved. A read error is thrown: a run must not fall back to the variable's list
 * because the saved one could not be read.
 */
export async function savedTopics(store: KeyStore): Promise<string | null> {
  const v = await store.get(CONFIG_KEY, 'json');
  return isObj(v) && v.v === 1 && typeof v.topics === 'string' && v.topics.length <= 4000 ? v.topics : null;
}

/**
 * How many topics the machine may add by itself, as saved on the setup page (v3.3): 0 to `limit`, or
 * null when nothing was saved there. A read error is thrown, like savedTopics: a run must not grow by
 * the variable's number because the saved one could not be read.
 */
export async function savedGrowMax(store: KeyStore, limit: number): Promise<number | null> {
  const v = await store.get(GROW_KEY, 'json');
  return isObj(v) && v.v === 1 && typeof v.max === 'number' && Number.isInteger(v.max) && v.max >= 0 && v.max <= limit ? v.max : null;
}

/** What the setup page takes as your own paying wallets: up to 10 addresses, comma- or space-separated. Null when one of them is not an address. */
export function parseOwnWallets(text: string): string[] | null {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  if (parts.length > 10 || parts.some((w) => !/^0x[0-9a-fA-F]{40}$/.test(w))) return null;
  return [...new Set(parts.map((w) => w.toLowerCase()))];
}

/** Your own paying wallets as saved on the setup page, lowercase. None saved, or a record that is not ours: an empty list. */
export async function savedOwnWallets(store: KeyStore): Promise<string[]> {
  const v = await store.get(OWN_KEY, 'json');
  if (!isObj(v) || v.v !== 1 || !Array.isArray(v.wallets)) return [];
  return v.wallets.filter((w): w is string => typeof w === 'string' && /^0x[0-9a-f]{40}$/.test(w)).slice(0, 10);
}
