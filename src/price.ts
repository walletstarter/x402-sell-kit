// v2.2: a price per topic (README, step 3). A topic uploaded with ?usdc= sells at that price; every other
// topic sells at PRICE_USDC. Prices are USDC with 6 decimals, kept as whole units so no float ever reaches
// a payment. No Hono here, so it can be tested alone.

/** The most one read of a topic may cost: buyers' wallets cap what they sign, and a typo should not ask for $500. */
export const MAX_TOPIC_PRICE_UNITS = 10_000_000n; // $10

/** Decimal USDC string to 6-decimal atomic units, or null when malformed or not above zero. */
export function atomic(usdc: string): bigint | null {
  const m = /^(\d{1,6})(?:\.(\d{1,6}))?$/.exec(usdc.trim());
  if (!m) return null;
  const units = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
  return units > 0n ? units : null;
}

/** A ?usdc= on upload: units, or null when it is not a price a topic may carry (malformed, zero, over the cap). */
export function topicPriceParam(v: string | undefined): bigint | null {
  if (v === undefined) return null;
  const units = atomic(v);
  return units !== null && units <= MAX_TOPIC_PRICE_UNITS ? units : null;
}

/** What one read of a topic costs: its own stored price when it is a valid one, else the default (PRICE_USDC). */
export function topicPrice(stored: string | undefined, fallback: bigint): bigint {
  const own = stored === undefined ? null : topicPriceParam(stored);
  return own ?? fallback;
}

/** Units back to the decimal string the kit shows and stores ("0.25", "1", "0.005"). */
export function usdcString(units: bigint): string {
  const whole = units / 1_000_000n;
  const frac = (units % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}
