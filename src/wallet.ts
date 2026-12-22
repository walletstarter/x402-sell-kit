// Sell kit v3: the machine wallet. The one key this Worker ever holds, YOURS, in YOUR Cloudflare
// account (the MACHINE_KEY secret). It signs USDC TransferWithAuthorization payments for the
// ingredients the machine buys (src/machine.ts), and nothing else: no approvals, no other tokens,
// no transactions (it needs and holds no ETH).
// HARD RULE, not configurable: it never signs while it holds more than $1 of USDC, and never signs
// more in a run than it held when the run started. The most it can ever lose is $1.

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

// No table of precomputed points: the library's default one takes several times a free Worker's whole
// CPU allowance to build on the first signature of every cold start. Without it a signature costs a
// little more each time and the first one costs the same as the rest.
secp256k1.Point.BASE.precompute(1);

/** HARD: the most USDC (6 decimals) the machine wallet may hold while it signs, and so the most it can lose. $1. */
export const CAP_UNITS = 1_000_000n;

/** The network a payment is signed on: chain id, USDC and USDC's EIP-712 domain (name(), version() onchain). */
export interface Chain {
  network: string;
  chainId: number;
  asset: string;
  name: string;
  version: string;
  rpcUrl: string;
  /**
   * Public RPCs that answer a Cloudflare Worker, asked in turn for the wallet's balance (your RPC_URL
   * replaces them all). The chain's own public endpoint comes last: on its first real run, 2026-12-21,
   * it gave a Worker no answer.
   */
  rpcUrls: readonly string[];
}

export const CHAINS: Readonly<Record<string, Chain>> = {
  'eip155:8453': { network: 'eip155:8453', chainId: 8453, asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', name: 'USD Coin', version: '2', rpcUrl: 'https://base-rpc.publicnode.com', rpcUrls: ['https://base-rpc.publicnode.com', 'https://base.gateway.tenderly.co', 'https://base-mainnet.public.blastapi.io', 'https://mainnet.base.org'] },
  'eip155:84532': { network: 'eip155:84532', chainId: 84532, asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', name: 'USDC', version: '2', rpcUrl: 'https://base-sepolia-rpc.publicnode.com', rpcUrls: ['https://base-sepolia-rpc.publicnode.com', 'https://sepolia.base.org'] },
};

export interface Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

const enc = new TextEncoder();
export const toHex = (b: Uint8Array): string => `0x${[...b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
export function fromHex(h: string): Uint8Array {
  const s = h.startsWith('0x') ? h.slice(2) : h;
  if (!/^([0-9a-fA-F]{2})*$/.test(s)) throw new Error('not hex');
  return Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
}
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};
function word(n: bigint): Uint8Array {
  if (n < 0n || n >= 1n << 256n) throw new Error('uint256 out of range');
  return fromHex(n.toString(16).padStart(64, '0'));
}

type Field = { name: string; type: string };
const DOMAIN: Field[] = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];
const TRANSFER: Field[] = [
  { name: 'from', type: 'address' },
  { name: 'to', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' },
  { name: 'validBefore', type: 'uint256' },
  { name: 'nonce', type: 'bytes32' },
];

/** EIP-712 encoding for flat structs of string, uint256, address and bytes32: all the types used here. */
function hashStruct(name: string, fields: Field[], data: Record<string, unknown>): Uint8Array {
  const typeHash = keccak_256(enc.encode(`${name}(${fields.map((f) => `${f.type} ${f.name}`).join(',')})`));
  const values = fields.map(({ name: k, type }) => {
    const v = data[k];
    if (type === 'string') return keccak_256(enc.encode(String(v)));
    if (type === 'uint256') return word(BigInt(v as string | number | bigint));
    if (type === 'address') {
      if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`${k} must be an address`);
      return word(BigInt(v));
    }
    if (type === 'bytes32') {
      if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${k} must be 32 bytes of hex`);
      return fromHex(v);
    }
    throw new Error(`unsupported EIP-712 type ${type}`);
  });
  return keccak_256(concat(typeHash, ...values));
}

/** The EIP-712 digest a wallet signs for one USDC TransferWithAuthorization on `chain`. */
export function transferDigest(auth: Authorization, chain: Chain): Uint8Array {
  const domain = hashStruct('EIP712Domain', DOMAIN, { name: chain.name, version: chain.version, chainId: chain.chainId, verifyingContract: chain.asset });
  const message = hashStruct('TransferWithAuthorization', TRANSFER, auth as unknown as Record<string, unknown>);
  return keccak_256(concat(Uint8Array.of(0x19, 0x01), domain, message));
}

/** The lowercase address of a secp256k1 secret key. */
export function addressOf(secret: Uint8Array): string {
  const pub = secp256k1.getPublicKey(secret, false);
  return toHex(keccak_256(pub.slice(1)).slice(-20));
}

/** An Ethereum signature (r ‖ s ‖ v, v = 27 or 28, low s) over a 32-byte digest. */
export function signDigest(digest: Uint8Array, secret: Uint8Array): string {
  const rec = secp256k1.sign(digest, secret, { prehash: false, format: 'recovered' });
  return toHex(concat(rec.slice(1), Uint8Array.of(27 + rec[0]!)));
}

/** The address that made an Ethereum signature over a digest. */
export function recoverAddress(digest: Uint8Array, signature: string): string {
  const b = fromHex(signature);
  if (b.length !== 65 || (b[64] !== 27 && b[64] !== 28)) throw new Error('signature must be r ‖ s ‖ v with v 27 or 28');
  const pub = secp256k1.recoverPublicKey(concat(Uint8Array.of(b[64]! - 27), b.slice(0, 64)), digest, { prehash: false });
  return toHex(keccak_256(secp256k1.Point.fromBytes(pub).toBytes(false).slice(1)).slice(-20));
}

/** A secret key from the MACHINE_KEY secret (0x + 64 hex), checked. Throws without ever echoing the value. */
export function keyFromHex(hex: string): Uint8Array {
  let b: Uint8Array;
  try {
    b = fromHex(hex.trim());
  } catch {
    throw new Error('MACHINE_KEY is not a valid key');
  }
  if (b.length !== 32 || !secp256k1.utils.isValidSecretKey(b)) throw new Error('MACHINE_KEY is not a valid key');
  return b;
}

/** A fresh random key and its address (machine-key.mjs). */
export function newKey(): { secret: Uint8Array; address: string } {
  const secret = secp256k1.utils.randomSecretKey();
  return { secret, address: addressOf(secret) };
}

/** What the machine uses to pay: an address and a signer bounded by what the wallet held when the run began. */
export interface Signer {
  address: string;
  /** USDC units this run may still sign: never more than the starting balance, itself at most $1. */
  readonly remaining: bigint;
  /** A signature for `auth`, or why not. Refuses anything not from this wallet or past `remaining`. */
  sign(auth: Authorization, chain: Chain): { ok: true; signature: string } | { ok: false; reason: string };
}

/** Whether a run may sign anything with this balance (USDC units). The $1 ceiling is the hard rule. */
export function balanceCheck(balance: bigint): { ok: true } | { ok: false; reason: string } {
  if (balance > CAP_UNITS) return { ok: false, reason: 'the machine wallet holds more than the hard $1 limit: nothing is signed until it holds $1 or less' };
  if (balance <= 0n) return { ok: false, reason: 'the machine wallet is empty' };
  return { ok: true };
}

/**
 * The run's signer. It refuses to exist above $1 or at zero, and refuses any payment that would take
 * the run past the balance it started with (or past `runLimit`, when that is lower). `known` is this
 * same key's address when the caller has just derived it (one curve multiplication saved), never
 * an address from anywhere else.
 */
export function signerFor(secret: Uint8Array, balance: bigint, runLimit?: bigint, known?: string): Signer {
  const check = balanceCheck(balance);
  if (!check.ok) throw new Error(check.reason);
  const address = known ?? addressOf(secret);
  // A run's own limit can only lower what it may sign, never raise it past the balance.
  let remaining = runLimit !== undefined && runLimit >= 0n && runLimit < balance ? runLimit : balance;
  return {
    address,
    get remaining() {
      return remaining;
    },
    sign(auth, chain) {
      let value: bigint;
      try {
        value = BigInt(auth.value);
      } catch {
        return { ok: false, reason: 'the amount is not a whole number of units' };
      }
      if (auth.from.toLowerCase() !== address) return { ok: false, reason: 'the authorization is not from the machine wallet' };
      if (auth.to.toLowerCase() === address) return { ok: false, reason: 'the machine wallet never pays itself' };
      if (value <= 0n || value > remaining) return { ok: false, reason: 'the payment would take this run past what the machine wallet held when it started' };
      remaining -= value;
      return { ok: true, signature: signDigest(transferDigest(auth, chain), secret) };
    },
  };
}
