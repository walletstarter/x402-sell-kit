#!/usr/bin/env node
// npm run machine-key
//
// npm run machine-key -- --show     (also prints the key once, for you to keep)
//
// Sell kit v3: makes the machine wallet's key and stores it as this Worker's MACHINE_KEY secret, in
// YOUR Cloudflare account, without writing it to disk. By default it prints the wallet's public
// address only, and then nobody, you included, can read the key back: whatever the wallet holds when
// you retire it stays behind (it is built to hold at most 1 USDC, but anything anyone sends it above
// that is stuck too, and stops the machine for good). With --show it also prints the key once, so
// you can keep a copy somewhere safe and move money out of the wallet yourself if you ever need to.
// It refuses to replace a wallet this Worker already has (a second run would leave the first
// wallet's money behind). To retire a wallet: npm run machine-key -- --replace
import { spawnSync } from 'node:child_process';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

const hex = (bytes) => `0x${Buffer.from(bytes).toString('hex')}`;
const wrangler = (args, options) => spawnSync('npx', ['wrangler', ...args], { shell: process.platform === 'win32', ...options });

if (!process.argv.includes('--replace')) {
  // A Worker that was never deployed has no secrets and this list fails: then there is nothing to replace.
  const listed = wrangler(['secret', 'list'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (listed.status === 0 && /"name"\s*:\s*"MACHINE_KEY"/.test(listed.stdout ?? '')) {
    console.error(`
This Worker already has a machine wallet (a MACHINE_KEY secret). Nothing was changed.
Its address is in GET /machine on your Worker. A new key would leave whatever the old wallet holds behind.
To replace it anyway: npm run machine-key -- --replace
`);
    process.exit(3);
  }
}

const secret = secp256k1.utils.randomSecretKey();
const address = hex(keccak_256(secp256k1.getPublicKey(secret, false).slice(1)).slice(-20));

const put = wrangler(['secret', 'put', 'MACHINE_KEY'], { input: `${hex(secret)}\n`, stdio: ['pipe', 'inherit', 'inherit'] });
const shown = process.argv.includes('--show') && put.status === 0 ? hex(secret) : null;
secret.fill(0);
if (put.status !== 0) {
  console.error('\nThe secret was not stored, so nothing was kept. Fix the wrangler error above and run this again.');
  process.exit(1);
}
console.log(`
Machine wallet: ${address}

Next:
  1. Add it to OWN_WALLETS in wrangler.toml, so its payments never count as your sales.
  2. Send it at most 1 USDC on your NETWORK (0.50 is plenty). It needs no ETH.
     Above 1 USDC it signs nothing until it is back at 1 or less.
  3. Set MACHINE_TOPICS in wrangler.toml, then: npx wrangler deploy
  4. Watch it: GET /machine on your Worker.
`);
if (shown) {
  console.log(`The key, shown once because you asked (--show). Keep it somewhere safe or not at all:\n${shown}\n`);
} else {
  console.log('The key was not shown and cannot be read back. Run with --show next time if you want a copy.\n');
}
