# TODO

Everything still open, in one place. Written 23 October 2026 from the code on `main`, the open pull
requests and the docs. Tick a line when its work lands on `main`, and add new work here, not
somewhere it will be lost.

The detail behind the money items is in [docs/revenue-todo.md](docs/revenue-todo.md), and the order of
the bigger steps in [12 Roadmap to 2028](docs/12-roadmap-2028.md).

## Now

- [ ] **Paid RPC.** The Alchemy key behind `SOLANA_RPC_URL` ran out of its monthly allowance on
      23 October, and every route that reads the chain answered 429 until it had room again. Make sure
      the plan, or another provider, has room for a month at the rate after #106
- [ ] **Old domain.** `thecircleco.xyz` expired on 21 October and Hostinger parked it; the API moved to
      `https://mercury-dev.unitlabs.xyz`. Still pointing at the old one:
  - [ ] the mobile app's API URL
  - [ ] the webhook URL in Relay's dashboard (until then, `funding-poll` settles deposits a minute or
        two late)
  - [ ] renew `thecircleco.xyz` or let it go
- [ ] **`PYTH_API_KEY`** is unset on the dev API, so the reference price is the issuer's alone and stops
      moving at the closing bell
- [ ] **Watch the jobs after #106.** "The node refused this pass" should be rare and only for the job
      that was refused, `wallet-events` should run every 30 seconds rather than every two minutes,
      and the hourly snapshot should read every account

## Pull requests

- [ ] [#97 Referral tracking](https://github.com/unitlabs-xyz/mercury/pull/97): conflicts with `main`.
      Renumber its migration after `0028_earn_consent`, then review and merge. The trade router builds
      on it
- [ ] [#74 Custom baskets](https://github.com/unitlabs-xyz/mercury/pull/74): review
- [ ] [#76 Copy pass](https://github.com/unitlabs-xyz/mercury/pull/76): conflicts with `main` since
      14 October. Rebase or close

## Local branches nobody has pushed

- [ ] `feat/import-stocks`: one docs commit, Part B of importing stocks answered and Part C corrected. Its spec is superseded by linked wallets; keep only what that branch adds to the transfer and basis rules.
      Push it or drop it
- [ ] `feat/trade-router`: its docs are on `main` now. The branch can go once #97 merges
- [ ] Prune the local branches whose pull requests have merged

## Before a public launch

- [ ] Replace silent signing with Privy signing scoped by policy
      ([ADR 0012](docs/adr/0012-silent-signing.md), Phase 1 step 1)
- [ ] Country check at sign-in, the restricted list, and a reason shown to anyone blocked
      ([revenue TODO §0](docs/revenue-todo.md#0--country-check-at-sign-in-prerequisite))
- [ ] Counsel signs off Earn's risk wording (`EARN_RISK_VERSION` 2026-10-22)
- [ ] Choose the one or two launch markets

## Product

**Notifications**

- [x] Inbox on web: money in, dividends and loan warnings, read or unread, behind the bell
      ([spec](docs/superpowers/specs/2026-10-27-notifications-inbox-design.md))
- [ ] Queued orders filled or refused at the open, once the trigger-order poller exists
- [ ] The inbox on mobile

**Earn**

- [ ] One Cash balance earning a variable rate, chosen at sign-up and not pre-checked
- [ ] Take what a buy needs out of Earn inside the buy's own transaction. Today the ticket points
      the person to Earn instead
- [ ] An Earn screen on mobile

**Invest: every stock, not 21**
([spec](docs/superpowers/specs/2026-11-17-invest-all-stocks-design.md))

- [ ] API: `scope=all` ordered by deepest pool, with `total` in the response
- [ ] API: a job that reads `tokens/v2/tag?query=verified` every 30 s and holds price, liquidity and
      24h change for every stock in memory. /invest and the portfolio read from it
- [ ] API: multipliers from `price/v3` hourly, spread across the hour. Share price = list price ÷
      multiplier
- [ ] API: stock pages keep `price/v3` through `CachedPriceBoard`, cached 7 s. Fill every call to 50
      mints: the opened stock's first, then the most liquid mints whose price has expired
- [ ] API: held mints leave `warmPrices` (the portfolio reads list prices)
- [ ] Confirm the API host doesn't charge for inbound traffic (the list call downloads about 14 GB a
      day; memory is replaced each pass, not accumulated)
- [ ] Web: /invest lists `scope=all`, default sort liquidity descending, real count in the header
- [ ] Web: "Liquid only" toggle beside the sector filter (featured rows only)
- [ ] Web: sparkline history only for the visible page
- [ ] Web: Movers, Most bought and Sectors use featured rows only
- [ ] API: lower the accepted-impact ceiling (`ACCEPTED_IMPACT`) from 10% to 5%, and show a clear
      refusal above it on the ticket
- [ ] Mobile: same list and order on the Invest tab

**Trading**

- [ ] Fee tiers: 0.5% / 0.35% / 0.25% by trade size, tested at the $2k and $20k edges
- [ ] Alert when a fill comes back without a fee
- [ ] Trigger orders: the poller the design called for. Until it exists, an order that would queue
      is refused instead
- [ ] Charge both signatures in the network cost (`fee.ts` charges one)

**Borrowing**

- [ ] The 0.25% borrow fee, once counsel agrees: in the loan's transaction, on the confirm screen and on
      `loan_event`
- [ ] "Buy more with credit": one tap to borrow and buy, capped at the 80% target, with the
      liquidation price shown

**Baskets**

- [ ] Glider basket fee: tenant `swapBps` to 50 once Glider confirms how it pays out, shown on the
      ticket
- [ ] Charge the network cost on basket deposits

**Referrals, after #97 merges**

- [ ] The flat reward per qualified friend instead of a fee share, once counsel agrees
      ([revenue TODO §4](docs/revenue-todo.md#4--referral-payouts-once-counsel-approves-the-flat-reward))
- [ ] Rewrite the rewards plan, which still assumes the fee share
- [ ] An Invite screen on mobile

**Card and cash out**

- [ ] Card with Bridge, after confirming its non-US issuing for the launch markets; Rain or Reap if not
- [ ] Cash out to a bank through Bridge

**Fees and the relayer**

- [ ] Move the fees out of the relayer's hot wallet. The trade router is the design
- [ ] Weekly check: SOL the relayer spent against the USDC it collected
- [ ] Decide whether Send keeps absorbing its signature

## Linked wallets: designed, in review

[ADR 0017](docs/adr/0017-linked-wallets.md) (proposed),
[spec](docs/superpowers/specs/2026-11-13-linked-wallets-design.md). Link up to 5 Solana wallets
beside the Mercury wallet, see them on web and iOS, act for them on web, move funds and baskets
into the Mercury wallet, and rebuild their past (cost, loan deposits, Earn interest) with a
history reader inside the API.

- [ ] Review the spec and accept or amend ADR 0017
- [ ] Sanctions screening for linked wallets: designed separately, not in this spec. Choose a
      provider and settle with counsel what happens to a wallet flagged after it was linked, before
      linking opens to the public
- [ ] Before linking opens (build step 3): `loan-watch` reads loans from Kamino's API instead of the chain.
      Token accounts and wallet streams already subscribe (#112); linking needs only
      `portfolio/accounts.ts` and `wallet-events/streams.ts` to list active wallets
- [ ] Watch public-lane connection count as links grow: ~10 subscriptions per wallet, 398 per
      Solana Vibe Station connection, no SLA
- [ ] Test on mainnet whether Phantom's scanner flags a multi-token move, and start domain
      verification with its security provider
- [ ] Build steps 1–7 (link, track, read on web and iOS, cost and P&L from history): the first release

## Trade router: designed, not to be built until the go-ahead

[ADR 0018](docs/adr/0018-trade-router.md) (proposed),
[spec](docs/superpowers/specs/2026-10-21-trade-router-design.md),
[plan](docs/superpowers/plans/2026-10-21-trade-router.md). It builds on #97.

- [ ] Pick the audit firm, and when
- [ ] Counsel: does routing swaps for a fee make Mercury an order transmitter in the launch markets?

## RPC and infrastructure

- [ ] If the routes still cost too much: serve balances from what `position-sync` already writes, and
      read the chain only after the person's own transactions
- [ ] Push instead of poll: account updates from a provider such as Helius
- [ ] A free keyed endpoint (Helius or QuickNode free tier) in `SOLANA_PUBLIC_RPC_URLS`, for more room
      on the jobs' lane
- [ ] `apps/web/src/api/pending-confirm.ts` keeps its 5-second interval in a hidden tab
- [ ] The jobs run inside the API, so it must run as one instance. Move them to their own process
      before scaling out

## For counsel, in one memo

- [ ] Is a country block at sign-in required, and for which list?
- [ ] Does a 0.25% borrow fee on top of Kamino make Mercury a lender in any launch market?
- [ ] Is a flat, capped, one-off referral reward allowed, with the friend's 90-day discount?
- [ ] Does building and routing swaps for a fee make Mercury an order transmitter?
- [ ] What wording and consent does Earn need in each launch market?
- [ ] California DFAL, if any US users stay

## For the founders

- [ ] Launch markets
- [ ] Fee tiers
- [ ] Perps: ever, or never (ADR 0009 stays as it is if never)
- [ ] Card issuer model: Bridge's pull at purchase, or a credit issuer
- [ ] The trade router's go-ahead and its audit
- [ ] Burn, runway and the raise; the thresholds that open Phase 2

## Partners

- [ ] Glider: how `swapBps` is paid out, and to which account
- [ ] Kamino: whether it will set a referrer share on the xStocks market (0% today)
- [ ] Bridge: our share of card interchange, and non-US issuing

## Docs

- [ ] The revenue and the fees-and-referrals docs the 14 October deck cites. Neither exists, and number
      12 is taken by the 2028 roadmap, so they need other numbers
- [ ] Specs, plans and ADRs written before 23 October describe `position-sync` at two seconds and
      batched RPC calls. They are records of what was decided then and stay as written;
      [03 Architecture](docs/03-architecture.md) has how it runs now
