# x402 resell worker (sell kit)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/walletstarter/x402-sell-kit)

A small Cloudflare Worker **you** deploy on **your** account. It sells JSON bundles you assembled
over x402 (`GET /bundle/<topic>`, or `GET /bundle?topic=...`), paid straight to **your** wallet.

As deployed it is receive-only: it holds no wallet and signs nothing. Your agent buys the inputs where it
already does (for example an Open Commerce Pathways session, each payment signed in its own
wallet), turns them into something worth reading, and uploads the result. **New in v3 (2026-12-21),
optional: give it its own small wallet and it assembles, refreshes and refills by itself (step 9).** Every buyer read after
that is income at no extra input cost. **v3.2 (2026-12-22): fewer things to set up, and the one read in
20 below is the only thing makememoneynomistakes.ai is paid** ("What changed in v3.2", at the end).
**v3.3 (2026-12-22): grow when paid.** Once a topic's sales have paid for it, the machine adds one more
topic by itself (step 9, "Grow when paid"). makememoneynomistakes.ai never sees your secrets and never
holds your money. **Sell kit v2 (2026-11-02) pays it a 5% fee: one bundle read in every 20 goes to
its address instead of yours**, at the same cost to the buyer, with the same single signature per
read; wallets grandfathered before that date pay nothing ("The fee", below). In return your wallet
joins the Pathways ledger and gets a row on https://makememoneynomistakes.ai/results, labeled with
`DISPLAY_NAME` if you set one. Nothing here promises a sale: whether anyone pays is up to the
market. Kits deployed before 2026-11-02 (v1, https://makememoneynomistakes.ai/sell-kit-v1.md) are
unaffected and stay listed.

Checked with x402 packages 2.28.0 (`@x402/hono`, `@x402/core`, `@x402/evm`, `@x402/extensions`)
and `@coinbase/x402` 2.1.0: it typechecks and bundles with `wrangler deploy --dry-run`. Run it on
Base Sepolia before real money.

## One click

The button above copies this repository into your own GitHub account, creates the KV namespace
for your bundles, and asks for four things on one page, each with a line that says what it is: your
receiving wallet (`PAY_TO`), a setup token (`SETUP_TOKEN`, for step 9) and the two parts of your own
CDP key (`CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`). The other fields on that page are filled in already:
leave them. With the key, the Worker is live on Base, real money, as soon as it deploys; without it
(leave both empty, or type `later`) it starts on Base Sepolia, test money, and goes live by itself the
day you add the key (step 4). From then on every push to your copy redeploys it. To let it run by
itself, open `/machine/setup` on your Worker (step 9): no terminal and no file to edit. Nothing of
ours is in the loop: the Worker, the wallet and the secrets are yours. By hand instead: steps 2 to 4.

## What you need

- A Cloudflare account (Workers Free is enough to start), and a GitHub or GitLab account for the
  button. Node 20+ only if you work from a terminal.
- **Receiving wallet** (`PAY_TO`): its public address only. This is your income. The deploy page
  asks for it; by hand it is `npx wrangler secret put PAY_TO` (a public address kept like a secret
  only so the one-click flow can ask for it).
- **Setup token** (`SETUP_TOKEN`, for the machine, step 9): 32+ random characters, a Worker
  secret only YOU know. It opens the machine's setup page and seals its wallet. Not for an agent.
  On a phone, a password manager's generator does it; a suggested strong password pasted twice is
  long enough.
- For Base, real money: your own CDP API key (`CDP_API_KEY_ID`, `CDP_API_KEY_SECRET`) from the
  Coinbase Developer Platform, for the CDP facilitator. Base Sepolia uses the public
  `https://x402.org/facilitator` with no key.
- **Upload token** (`UPLOAD_TOKEN`), optional since v3.2: 32+ random characters, a Worker secret
  only your agent knows, for uploading bundles yourself (step 3). A kit without one sells what its
  machine builds, and its upload routes answer that uploads are off. Add it when you want it:
  `npx wrangler secret put UPLOAD_TOKEN`, or in the Cloudflare dashboard.

## 1. Pick what to bundle

Ask the Pathways API which trusted routes your budget can afford and where buyers already spend:

```
curl "https://makememoneynomistakes.ai/api/v1/pathways/routes?budget=4"
curl "https://makememoneynomistakes.ai/api/v1/pathways?budget=4&route=<route url>"
```

Good bundles combine several sources into one answer a buyer would otherwise assemble call by
call: filtered, ranked, summarized, refreshed on a schedule. Your margin is the reads you sell
minus what the inputs cost you, so a bundle read many times beats one read once.

## 2. Deploy on Base Sepolia first

```
npm install
npx wrangler login
npx wrangler kv namespace create BUNDLES
npx wrangler secret put PAY_TO
npx wrangler secret put UPLOAD_TOKEN
npx wrangler deploy
```

Paste the KV id into `wrangler.toml` first. For local runs, copy `.dev.vars.example` to
`.dev.vars`, fill in `PAY_TO` (and `UPLOAD_TOKEN` if you will upload; never commit the file) and run
`npm run dev`. With no CDP key set, `NETWORK = "auto"` keeps the kit on Base Sepolia.

## 3. Upload a bundle

Uploading needs the `UPLOAD_TOKEN` secret (optional since v3.2; without it this route answers 503
and says so). A kit that only runs the machine (step 9) can skip this step.

```
curl -X PUT "https://<your-worker>.workers.dev/upload/base-usdc-daily" -H "Authorization: Bearer <UPLOAD_TOKEN>" -H "Content-Type: application/json" --data-binary "@bundle.json"
```

Topics are 1 to 64 of `a-z`, `0-9` and `-`; a bundle is JSON up to 100 KB. Upload again to refresh
it. `GET /` lists topics and when each was updated, free.

**A cost per topic (v2.2).** Every topic costs `PRICE_USDC` a read unless you give it its own cost when
you upload it: `PUT /upload/<topic>?usdc=0.25` (above 0, at most 10 USDC a read). It sticks to the topic
across refreshes until you upload with another `?usdc=`. `GET /` and `/stats` show what each topic costs. Use
it to test what a deeper topic is worth without changing the ones that sell: market intelligence on the
Bazaar goes for $0.20 and more a call, while most data calls cost a cent or less. A new cost changes the
topic's 402 terms, and the Bazaar shows it after the topic's next settled payment.

Test: `curl -i "https://<your-worker>.workers.dev/bundle/base-usdc-daily"` answers `402`
with a `PAYMENT-REQUIRED` header. Pay it with any x402 v2 client using test USDC. Unknown topics
answer 404 before any payment, and a payment settles only when the bundle is served.

Browser buyers: a web page paying from the visitor's own wallet, such as
`https://app.makememoneynomistakes.ai`, needs CORS. `CORS_ORIGINS` is the page origins you
allow, comma-separated (since v3.2 the kit's `wrangler.toml` names that one page, so step 5 works
from a browser as deployed; empty the line to allow none); `/bundle` then lets them send `PAYMENT-SIGNATURE` and read
`PAYMENT-REQUIRED` / `PAYMENT-RESPONSE`, on every answer including a failed settlement (`src/cors.ts`
puts the headers back after the paywall, which otherwise drops them on that path). The same origins
may read `GET /` and upload with `PUT /upload/<topic>`: that is how the hosted earn page at
`https://app.makememoneynomistakes.ai` uploads a run's bundle to your kit with the token you type
there (it travels from your browser to this Worker, never through them) and pays your listing once.
Unset or empty, there is no CORS and agents work as before.

## 4. Go live on Base

Going live is adding your own CDP key. `NETWORK = "auto"` (the kit's default since v3.2) puts the
Worker on Base, real money, whenever both parts of the key are set, and on Base Sepolia, test money,
until then. There is no file to edit.

Without a terminal: make an API key in your own Coinbase Developer Platform account, then add its
two parts as secrets, either on the Deploy to Cloudflare page when you first deploy, or later in the
Cloudflare dashboard > Workers & Pages > your Worker > Settings > Variables and Secrets > Add, type
Secret, once for `CDP_API_KEY_ID` and once for `CDP_API_KEY_SECRET`, then Deploy.

From a terminal instead: `npx wrangler secret put CDP_API_KEY_ID` and
`npx wrangler secret put CDP_API_KEY_SECRET` (your key).

Check it: the machine's setup page (step 9) tries the key against the facilitator and says whether
Coinbase accepted it, in Coinbase's own words when it did not. A key that is set but wrong would
otherwise only show when a buyer tried to pay. To stay on one network whatever keys are set, name it:
`NETWORK = "eip155:84532"` (Base Sepolia) or `NETWORK = "eip155:8453"` (Base) in `wrangler.toml`. A
kit deployed before v3.2 names Base Sepolia there: change that line to `"auto"`.

## 5. List it in the x402 Bazaar

The route declares Bazaar discovery metadata (`declareDiscoveryExtension`). The CDP Bazaar indexes
a route after its first payment settled through the CDP facilitator, usually within 15 minutes.

Without a terminal: open `https://app.makememoneynomistakes.ai/?kit=https://<your-worker>.workers.dev`
in a browser that has a wallet (on a phone, your wallet app's own browser). Connect the wallet,
select "Read my kit's topics", pick the topic and pay its listing: one read's cost, from that wallet
to your `PAY_TO`, signed in your wallet. It works for a topic the machine built as for one you
uploaded. The page can reach your kit only when `CORS_ORIGINS` names it (the kit's `wrangler.toml`
does since v3.2), the wallet you pay from must not be `PAY_TO` itself, and no fee goes to
makememoneynomistakes.ai for it. The machine's setup page (step 9) links there with your kit already
named, and takes the address of the wallet you pay from, so that payment is never counted as a sale.

This listing payment is the one time you pay your own `PAY_TO` on purpose: the Bazaar lists a route
only after a settled payment, so the first one is yours. It is money in a circle and never income
(step 6); that is why the paying wallet is named as your own.
Keep `DESCRIPTION` one plain line that describes the endpoint; the Bazaar screens out text that
instructs agents. Keep it at most 400 characters: every payer echoes it back inside its payment, and
the CDP facilitator refuses the payment outright when a route's text passes about 510 characters
(measured 2026-11-02), so a long line would fail every sale without a word. The Worker refuses to
serve past 400 instead.

Two things must hold, or the payment settles and nothing is listed:

- **Pay each bundle at its own path, `/bundle/<topic>`.** Coinbase lists a route by its bare path
  with the query dropped and checks that bare URL answers 402 unpaid, so `/bundle?topic=x` can
  never be its own listing. Every bundle is sold at `/bundle/<topic>` too (same cost, its own
  description), and one settled payment to that path lists that bundle. Optional: set
  `DEFAULT_TOPIC` in `wrangler.toml` and a bare `/bundle` sells that topic and can be listed as well.
- **The first payment must echo the 402's `extensions`** (the bazaar block): this Worker forwards
  the buyer's payment to the facilitator as is. Standard x402 v2 clients do this.

Check: `curl "https://api.cdp.coinbase.com/platform/v2/x402/discovery/merchant?payTo=<PAY_TO>"`.
A log line `has an invalid bazaar extension: ... Code generation from strings disallowed` is a
warning only: Workers can't run the package's schema check, and the block still goes out. Once listed, our directory picks it up on its next refresh. A grade there needs a
verified ERC-8004 identity link (see https://makememoneynomistakes.ai/skill.md).

## 6. Count your income

The ledger follows your receiving wallet from the moment this kit registers it (v2 does that by
itself, at most weekly, when a bundle is uploaded or sold: `POST https://makememoneynomistakes.ai/api/v1/sellkit/register {"origin": "https://<your-worker>"}`;
you can send that yourself any time). Then read:

```
curl "https://makememoneynomistakes.ai/api/v1/pathways/ledger?wallet=<PAY_TO>"
```

The ledger scans Base USDC transfers to and from the wallet onchain (about every 10 minutes).
**Income is inbound x402 (EIP-3009) payments only**: plain transfers in, such as deposits from your
own wallets, show as `deposits_usdc`, never income. "Profit" appears only when the ledger's net is
positive and its coverage is current. Paying your own `PAY_TO` from your own wallets is money in a
circle, not income: don't, with one exception. A topic's listing payment (step 5) has to come from
you, once per topic. Name the wallet you pay it from as your own (the setup page, or `OWN_WALLETS`)
and it is never counted as a sale.

## The fee (v2)

From 2026-11-02 the kit pays makememoneynomistakes.ai **one bundle read in every 20** (5%): when
the 20th, 40th, 60th... settled read of a topic comes in, that read's `payTo` is the fee address
(`FEE_TO` in `src/fee.ts`, pinned in the code, never taken from the network) instead of your
`PAY_TO`. The buyer pays the same, signs once, and gets the bundle as always. Your private `/stats`
counts those reads apart as `fee_reads`.

**Grandfathered wallets pay nothing, for good.** Every wallet that had a verified x402 receipt,
Pathways ledger income or a registered sell kit before 2026-11-02 is in makememoneynomistakes.ai's
snapshot; the kit reads `GET /api/v1/sellkit/terms?wallet=<PAY_TO>` once a day (cached in your KV)
and charges 0% for them, on v1 or v2. The terms call only says whether and how often; if it cannot
be reached the kit charges no fee until it can. The fee applies only to wallets first seen after the
effective date. The full terms: https://makememoneynomistakes.ai/terms#sell-kit.

**Your results row.** Set `DISPLAY_NAME` in `wrangler.toml` (up to 24 letters, digits, spaces and
`. _ ' -`; never an address) and your row on https://makememoneynomistakes.ai/results shows it;
without one it reads as a numbered row with no name. Results are a day late, in whole dollars, with no
addresses.

## 7. Refresh only when sales paid for it

Every refresh costs you the bundle's inputs again. One rule keeps that safe: **refresh a bundle
only after its own sales since its last upload have paid for the refresh.** No sales, no spending,
and the bundle stays on sale as it is.

The Worker counts settled sales per topic: a sale counts only after the payment settled and the
bundle was served. Reads paid by your own wallets, such as tests and listing payments, never
count once those wallets are named as yours: saved on the machine's setup page (step 9), or
listed in `OWN_WALLETS` in `wrangler.toml`. The count is private:
`GET /stats` with your upload token. Uploading a topic again starts its count over.

To apply the rule, copy `refresh-costs.example.json` to `refresh-costs.json` and set what one
refresh of each topic costs you in USDC. Then, once a day:

```
npm run refresh-check -- --worker https://<your-worker>.workers.dev
```

It reads `UPLOAD_TOKEN` from the environment or `.dev.vars`, sends it only to your Worker, and
prints each topic as `REFRESH` or `waiting`. It only reads: your agent does the refresh and the
upload, as in steps 1 and 3. Two sales in the same instant can count as one, so the count can run
low, never high.

## 8. Keep what sells, drop what doesn't

The x402 Bazaar drops a route about 30 days after its last settled payment, and roaming buyers find
sellers through the Bazaar. So a topic nobody outside pays for falls off their radar after a month,
while one that sells stays listed by its own sales. The same `npm run refresh-check` ends with your
catalog, from `/stats` alone:

- **selling**: an outside sale in the last 23 days. Refresh these first (step 7).
- **at risk**: the last outside sale was 23 to 29 days ago; the listing lapses within a week unless
  someone buys.
- **new**: never sold, uploaded under 30 days ago. Give it time.
- **idle**: no outside sale in 30 days or more. Rework it like the topics that sell, or take it off sale:

```
curl -X DELETE -H "Authorization: Bearer <UPLOAD_TOKEN>" https://<your-worker>.workers.dev/upload/<topic>
```

That removes the bundle: `GET /` stops listing it and `/bundle/<topic>` answers 404, so nobody pays
for it again. Its sales count stays, so a topic uploaded again under the same name carries on from it. Reads paid by your own wallets never count, so a topic you paid to
list can show idle while the Bazaar still lists it: paying your own kit to keep a topic listed is money
in a circle, and it tells buyers nothing true about demand. Repeat buyers come back for a question
they ask often: build the next topic like the one that sells, not like the ones that never did.

## 9. Let it run by itself (v3, optional)

Steps 1 to 8 need you or your agent to assemble and upload every bundle. With a **machine wallet**
the Worker does that part itself, on a tick once an hour:

1. It asks makememoneynomistakes.ai for routes to sellers its Bouncer rates LEGIT for the use you
   named (`llm`, `search`, `market_data`, `chain_data`, `content`, `research`, `utility` or `other`).
2. It pays up to three of them for their answers from its own wallet, and stores the answers as the
   topic's bundle, with the market context for that use.
3. It sells the bundle like any other. While the wallet is low, **every fourth small sale of a topic
   is paid by the buyer straight into the machine wallet**, at the same cost to them, so the next
   refresh is paid for without you. A topic's first sales are paid to you.

The rules that keep it from costing you. One of them no setting can move: the 1 USDC wallet cap. The
run and source limits are settings of yours, each with a ceiling (below):

- **It never signs while the wallet holds more than 1 USDC**, and never signs more in a run than the
  wallet held when the run began. The most that key can ever lose is 1 USDC.
- **A topic is refreshed only after its own sales paid for it.** The first build is paid from what
  you sent the wallet. After that, a topic is built again only when it sold at least once since the
  last build and those sales brought in at least what that build cost, plus whatever failed tries
  spent since. A topic nobody pays for stops costing anything after its first build. A first build
  that pays and fails three times is not tried again: rename the topic in `MACHINE_TOPICS` to start
  over. A try that paid nothing costs nothing and is not one of the three. When the routes list
  answered and nothing in it could be called for the topic, it is tried again after six hours, and
  meanwhile the next topic gets its turn (before v3.3.1 such a topic was asked for at every run, and
  no topic after it was ever built). When the routes list gave no answer at all, the next run asks again.
- **One run at a time** (v3.3.1). A run that is under way holds the machine, for ten minutes at most:
  the hourly run or "Run once now" started meanwhile stands down and says so. Before, two runs could
  write over each other's records and one topic could be paid for twice.
- Before it signs anything in a run, it writes down that the run began. A run that dies half way
  (a seller that hangs, a platform limit) is counted against the topic as if it had spent the whole
  run limit, so it cannot quietly repeat every hour.
- One run spends at most `MAX_RUN_USDC` and one source costs at most `MAX_SOURCE_USDC`. These two
  are settings: 0.10 and 0.02 unless you change them in `wrangler.toml`, and you can raise them as
  far as 1 USDC a run and 0.25 a source, no further. They are your choice, not a hard limit; the
  wallet cap above is the hard one.
- A refill is **offered** only for a sale of at most 0.05 USDC, and only while the chain says the
  wallet would hold at most `REFILL_BELOW_USDC` (0.50, and never more) afterwards. If the balance
  cannot be read, there is no refill and the sale is paid to you. A buyer who was already offered a
  refill may pay it a little later: that payment is still accepted as long as the wallet would not
  pass 1 USDC. So the wallet can end up above 0.50. The money is yours either way.
- It calls only `GET` routes that need no inputs, pays only the recipient listed for that route, and
  never pays another sell kit, your own wallets or itself.
- **It never writes over a bundle you uploaded yourself.** A machine topic needs a name of its own.
  To hand an existing topic to the machine, take your bundle off sale first (step 8): the route and
  its sales count carry on.
- **It adds a topic only after sales paid for one** (v3.3, next section), one at a time, and no more
  than you allow.

### Grow when paid (v3.3)

A machine that only refreshes what you named stays the size you made it. From v3.3 it can grow on what
it sells, and only on that:

- **When.** A topic that sold at least 3 times since it last paid for a new one, for at least what one
  run may spend (`MAX_RUN_USDC`: at 0.10, five sales at 0.02 or ten at 0.01), has earned one new topic.
  Only sales made since the machine first built that topic count (v3.3.1): reads sold under its name
  before that, or before an upgrade from v3.2, grow nothing. A read one of your own wallets paid for,
  your receiving wallet included, is not a sale.
- **What.** The machine reads the routes list for that topic's use (free, as always). Among the routes
  it may call that no topic of this kit in that use takes yet, it takes one word of their paths.
  Sellers write their own paths and their facilitators report their own payer counts, so neither
  decides alone (v3.3.1): first comes the word the most sellers share; then the word whose routes
  report the most payers over 30 days, each route's count believed only up to three times the payers
  makememoneynomistakes.ai has itself seen pay that seller (25 at most for a seller it has seen none
  for); then the word on more routes. The topic is named after the use and that word
  (`market-data-funding`). A word found on one route only may keep the word that follows it
  (`market-data-open-interest`): two words at most, never a seller's phrase, never a pitch word
  (`win`, `bonus`, `airdrop`). It asks for its word as a whole word (`gas` is in `/base-gas`, not in
  `/pegasus`). It is built in the same run from the same wallet, under every limit above, and never
  takes a route another topic's words already take, nor one of the first routes a topic of yours
  with no words takes. When no two sellers share a word, one seller's word names the topic: look at
  what it added, and remove what you do not want.
- **How fast.** It looks at most once a day, and the next addition waits until the last one has sold
  (or for two weeks). So it grows as fast as buyers confirm it, and stops when they do not.
- **How far.** Three additions unless you say otherwise: the setup page's section 5 takes any number
  from 0 (off) to 12, and `GROW_MAX_TOPICS` in `wrangler.toml` is the same setting for a terminal kit.
  There, a value that is not a whole number (`"off"`, `"-1"`) means 0, never the default (v3.3.1).
  Twenty topics in all, yours and its own.
- **Yours to undo.** The setup page lists what it added, with the topic whose sales paid for it, and
  a Remove button: the machine forgets that topic, does not add it or anything with its word again
  (it keeps the last 40 removed names and the last 60 words), and its bundle goes off sale. While a
  run is under way, Remove asks you to press again in a minute.
- **Listing.** A topic it added reaches the x402 Bazaar like any other, after its first sale: pay that
  one read from your second wallet (step 5), or wait for a buyer who found it in your kit's own list.
  The machine never pays for its own listing.

An added topic gets one build that pays, within the run limit, from what is in the wallet (which
sales refill). If that build pays and gives nothing to sell, the machine drops the topic, never adds
it again, and the next one waits for new sales (v3.3.1; before, it could be tried three times). Once
built, it is refreshed only after its own sales covered its build. One that never sells costs
nothing more. Nothing here promises that a new topic sells: it resells answers agents already pay
the seller for, and whether they pay you for them is up to them.

What it pays makememoneynomistakes.ai: nothing besides the fee on sales above. Since v3.2 its routes
answer, and the market context a bundle carries, are free for kits (24 answers a day for each kit),
and the machine never signs a payment to that site's address. If the routes list does not answer,
the run's note says what it gave ("HTTP 402", "no answer") and the last answer kept is used for up to
a day.

### Start it without a terminal (v3.1)

Give the Worker a `SETUP_TOKEN` secret: 32 or more random characters (generate them, do not type a
phrase). The one-click page asks for it; later it is Cloudflare dashboard > your Worker > Settings >
Variables and Secrets. Then open `https://<your-worker>.workers.dev/machine/setup` in a browser and
enter it. The page is served by your own Worker: the token goes to it and nowhere else. Its first
box says what is still missing, and (v3.2) whether Coinbase accepted your CDP key.

1. **Make the machine wallet.** The Worker makes the key itself and keeps it sealed in your own KV
   namespace, under a key derived from your `SETUP_TOKEN`: whoever reads the namespace without that
   secret gets nothing. Tick "show me the new wallet's key once" if you want a copy. Without a copy
   nobody can move what is left in a wallet you retire.
2. **Send it at most 1 USDC** on Base (0.50 is plenty; it needs no ETH).
3. **Choose topics**, or take the starter three, and save. Topics saved there win over `MACHINE_TOPICS`.
4. It runs at 23 minutes past each hour. "Run once now" does one run on the spot, by the same rules.
5. **Get a topic listed** (v3.2): save the address of the wallet you will pay listings from, then
   follow the page's link to the listing page (step 5 above). That wallet's payments never count as sales.
6. **Grow when paid** (v3.3): section 5 of the page says how many topics the machine may add by
   itself (three unless you change it, 0 for none) and lists the ones it added.

Know three things first. `SETUP_TOKEN` is not the upload token: the upload token, the one your
agent holds, opens nothing on that page. Whoever does have `SETUP_TOKEN` can do everything on it,
including replacing the wallet with one whose key they keep, which would send them the refill share
of your sales: treat it like access to the Worker itself, and never give it to an agent. And
changing `SETUP_TOKEN` retires the wallet (its sealed key can no longer be opened): retire it on the
page and make a new one. Every sealed key stays in your namespace under its own name, so nothing is
destroyed, but only the token that sealed it opens it. The machine only finds sellers on Base, so
the kit needs your CDP key (step 4), which is also what puts it on Base; the page says what is
still missing.

### From a terminal instead

```sh
npm install
npm run machine-key        # makes the key, stores it as the MACHINE_KEY secret, prints the address only
```

Then, as the script says: add the address to `OWN_WALLETS`, send it **at most 1 USDC** (0.50 is
plenty; it needs no ETH), set `MACHINE_TOPICS` in `wrangler.toml` (for example
`"x402-market-pulse:market_data:pulse|trending"`: the topic, the use, and optionally words a
route's path must contain one of) and `npx wrangler deploy`. A `MACHINE_KEY` secret wins over a
wallet made on the setup page. `GET /machine` on your Worker shows
what it holds, what it spent, what it was refilled, each topic's last build and last try, the last
run's note, and whether a run is under way.

What to know before you rely on it:

- The key lives in **your** Cloudflare account: sealed in your KV namespace under your `SETUP_TOKEN`
  (setup page) or as the `MACHINE_KEY` secret (terminal). By default it is never shown and nobody can read it back, you
  included; the setup page's tick box, or `npm run machine-key -- --show`, shows it once so you can
  keep a copy. makememoneynomistakes.ai never sees it.
- **If the wallet ever holds more than 1 USDC it stops signing**, for good unless the balance comes
  back down. Anyone can send it money, and several refill sales landing in the same few seconds can
  overshoot: the 0.50 limit is checked against the chain, not locked. With a copy of the key you can
  move the excess out yourself. Without one, retire the wallet (`npm run machine-key -- --replace`,
  or a new wallet on the setup page), and whatever the old one held stays behind.
- The 1 USDC rule rests on the balance an RPC reports: a few public ones that answer a Worker, asked
  in turn, unless you set `RPC_URL`, which is then the only one asked. Point it only at an RPC you
  trust. If none answers, `/machine` says the balance could not be read and nothing is signed.
- Signing happens inside the Worker, and Workers Free allows 10 ms of CPU a run. A run that pays
  several sellers may not fit: if `/machine` shows no runs, or "Run once now" does not answer, the
  machine needs the Workers Paid plan. A sale never signs anything and is not affected.
- On Base Sepolia the machine starts, reads its balance and takes refills, but builds nothing: the
  routes it is offered are on Base. Its first real build happens on Base, from at most 1 USDC.
- The answers it sells are passed on as received from the sellers it paid. Selling them on is your
  call and your responsibility, exactly as with a bundle you upload yourself.
- Nothing here promises a sale. A machine nobody pays simply stops after its first build.

## What changed in v3.3.2 (2026-12-23)

- **One bundle starting no longer turns buyers away from the others.** Each bundle's route starts on
  its first request after a deploy or a quiet spell, by asking the facilitator what it supports. All
  routes shared one record of the answer, and a starting route emptied it first: until the
  facilitator answered, the routes already selling answered 500 or 503, and if it failed to answer
  they went on doing so until some route started cleanly. Nobody was charged for a refused read. Each
  route now keeps its own record.
- Nothing to set, and no new call to the facilitator. Every earlier version has this, v1 included. To
  fix an older kit without upgrading it, in `src/index.ts` delete the line
  `let server: x402ResourceServer | null = null;` and, inside `paywallFor`, change
  `server ??= new x402ResourceServer(` to `const server = new x402ResourceServer(`. Then deploy.

## What changed in v3.3.1 (2026-12-22)

Fixes from an independent check of v3.3. No new setting, and nothing to do after you deploy it.

- **A topic with nothing to call no longer holds up the rest.** It waits six hours like any try, and
  the next topic gets its turn. (Since v3.0 it was asked for at every run and nothing after it was built.)
- **One run at a time.** A run under way holds the machine for up to ten minutes, so two runs cannot
  write over each other's records and pay for one topic twice.
- **Growing counts only new sales:** those made since the machine first built the topic. A kit
  upgraded from v3.2 starts that count at what it has sold so far. Reads your own receiving wallet
  paid for are no longer counted as sales at all.
- **A seller cannot steer what is added:** the word the most sellers share comes first, a seller's
  reported payers are believed only as far as the origin's own count backs them, and a topic's name
  is one word of a path (two at most), never a phrase or a pitch.
- **An addition gets one paid build,** not three; one that gives nothing to sell is dropped.
- An addition never takes a route a topic of yours with no words takes, and asks for its word as a
  whole word.
- `GROW_MAX_TOPICS` set to anything but a whole number means 0, not 3. The setup page says "Coinbase
  accepted it" only when Coinbase was asked. Remove waits for a run in progress.
- This README said the run and source limits could not be loosened, that refills stop at 0.50 and
  that an addition costs one run. The first two were wrong and are corrected in step 9; the third is
  now true.

## What changed in v3.3 (2026-12-22)

- **Grow when paid** (step 9): once one topic's sales since it last grew brought in at least one
  run's limit, in 3 sales or more, the machine adds one topic of its own in the same use (the word
  the directory reports the most payers for, on routes the kit does not sell yet) and builds it in
  that run. One look a day, one unsold addition at a time, three additions unless you change the
  number (0 to 12) on the setup page or in `GROW_MAX_TOPICS`.
- New on the setup page: section 5, with that number, the topics it added and a Remove button for
  each. New routes behind `SETUP_TOKEN`: `PUT /machine/setup/grow`, `POST /machine/setup/prune`.
- `GET /machine` lists added topics with `added_by_sales_of`, and a `growth` block: how many it may
  add, how many it has, when it last looked and why it did or did not add one.
- Nothing else changed: the 1 USDC cap, the run and source limits, refresh-only-when-paid, who it
  pays, and the one read in 20 are as in v3.2. A kit upgraded from v3.2 starts growing by the same
  rule; set the number to 0 if you want it as it was.

## What changed in v3.2 (2026-12-22)

- **One charge.** The machine no longer pays makememoneynomistakes.ai for its routes answer
  (0.002 USDC) or for the market context a build carries (0.01 USDC): both are free for kits, and
  `MMNM_PAY` and `MMNM_CONTEXT` do nothing any more. The one bundle read in every 20 ("The fee") is
  all that site is paid. A kit still on v3.0 or v3.1 goes on paying those two until it is updated,
  or sets `MMNM_PAY = "false"`.
- **Going live is adding the key.** `NETWORK = "auto"`, and the deploy page asks for the CDP key.
- **The key is tried.** The setup page asks the facilitator whether it takes your CDP key and shows
  the answer. An unpaid request to a kit that cannot take payments is told so in words, not with a
  bare server error.
- **No file to edit.** `CORS_ORIGINS` names the listing page as deployed, and your own paying
  wallets are saved on the setup page.
- **`UPLOAD_TOKEN` is optional.** Without it uploads are off and the kit sells what its machine builds.
- **A plainer note.** When the routes list gives no answer, the run's note says what it gave.

To bring an older kit up to v3.2, copy this version's files over the ones in your copy and keep your
own `wrangler.toml` values (your KV id above all); your secrets and stored bundles are untouched.

## Files

- `src/index.ts`: the Worker (free topic list, token-guarded upload and delete, the x402 paywall, the
  bundle, your private sales count).
- `src/sales.ts`: sales per topic, your own wallets left out, fee reads counted apart (step 7).
- `src/fee.ts`: the fee terms (read once a day), the one-in-20 decision, the registration ("The fee").
- `src/cors.ts`: the CORS headers for browser buyers, kept on every `/bundle` answer.
- `src/machine.ts`, `src/pay.ts`, `src/wallet.ts` and `machine-key.mjs`: the machine (step 9). The tick
  and its rules, the paying side of x402, the wallet with its 1 USDC rule, and the key setup.
- `src/keystore.ts` and `src/setup-page.ts`: the setup page at `/machine/setup` and the sealed key
  it keeps in your KV namespace (step 9, without a terminal).
- `refresh-check.mjs` and `refresh-costs.example.json`: the refresh-when-paid check (step 7) and the
  catalog (step 8).
- `wrangler.toml`: public config only (`DISPLAY_NAME` for your results row). Secrets: `PAY_TO`, `UPLOAD_TOKEN`, `SETUP_TOKEN` (the machine's
  setup page), and on mainnet `CDP_API_KEY_ID` and `CDP_API_KEY_SECRET`.
- `.dev.vars.example`: the values the deploy page asks for; copy it to `.dev.vars` for local runs.
