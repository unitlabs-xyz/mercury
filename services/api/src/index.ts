import { kaminoLoans } from "./lending/kamino-loans.js";
import { XSTOCKS_MARKET } from "./lending/kamino.js";
import { serve } from "@hono/node-server";
import {
  backgroundDeps,
  buildAuthDeps,
  buildDeps,
  buildReadDeps,
  buildReconcileDeps,
  readConfig,
  syncConfiguredCatalog,
} from "./deps.js";
import { applyMigrations } from "./db/migrate.js";
import { createRelayClient } from "./funding/relay.js";
import { createFundingStore } from "./funding/store.js";
import { pollUnsettledDeposits } from "./funding/poll.js";
import { syncStocks } from "./stocks/sync.js";
import { watchMultiplierAnnouncements } from "./stocks/announcements.js";
import { warmPrices } from "./prices/warm.js";
import { RECORD_MAX_AGE_MS, prunePriceBars, recordPriceBars } from "./prices/record.js";
import { pruneNotifications } from "./notify/inbox-queries.js";
import { pruneLinkChallenges } from "./wallets/store.js";
import { viewedRecorder } from "./wallets/viewed.js";
import { linkedViewings, viewedTiers } from "./jobs/tiers.js";
import { syncAllPositions } from "./portfolio/sync.js";
import { syncAllWalletEvents } from "./wallet-events/sync.js";
import { KAMINO_LENDING_PROGRAM } from "./lending/kamino.js";
import { snapshotAllPortfolios } from "./portfolio/snapshot.js";
import { missedSnapshots } from "./portfolio/snapshot-retry.js";
import { watchAllLoans } from "./lending/watch-loans.js";
import { pledgedByMint } from "./lending/pledged.js";
import { sharePriceOn } from "./earn/share-price.js";
import { loggingNotifier, resendNotifier } from "./notify/resend.js";
import { createApp } from "./app.js";
import { inMemoryBuilds } from "./relay/builds.js";
import { keypairRelaySigner } from "./relay/signer.js";
import { exitOnUncaught, oneLineErrors } from "./log.js";
import { telemetryEndpoint } from "./telemetry/otel.js";
import { forwardConsoleToOtel } from "./telemetry/console-logs.js";
import { every, type EveryDeps } from "./jobs/every.js";
import { cadence, presence } from "./jobs/presence.js";
import { pushed } from "./jobs/pushed.js";
import { watchAddresses, type Watch } from "./jobs/watch.js";
import { tokenAccountAddresses } from "./portfolio/accounts.js";
import { streamAddresses } from "./wallet-events/streams.js";
import { logger } from "./log/index.js";
import { rotatingFetch, SolanaRpc, USDC_MINT } from "@mercury/chain";
import { budget, budgeted, budgetedLending } from "./history/budget.js";
import { costPass, historyPass, listedMints } from "./history/runner.js";
import { YahooHistory } from "@mercury/market";
import { laneRefusedWithin } from "./jobs/strain.js";

/*
 * First, so that nothing after it, a bad config included, logs a stack trace.
 * See `log.ts`; LOG_STACKS=1 turns both off.
 */
oneLineErrors();
exitOnUncaught();
/*
 * Anything that still writes to the console, on to the collector.
 *
 * Our own code logs through pino now (`log/index.ts`), so this is no longer
 * the path our log lines take — it is the net under everything else. Hono, the
 * Solana libraries and the Kamino SDK all write to the console on their own,
 * and without this their output stops at the container's stdout, which nothing
 * reads: `grafana/otel-lgtm` ingests OTLP only.
 *
 * After `oneLineErrors`, so an Error has already become its one line by the
 * time this reads the arguments. Reversed, the forward would see the raw Error
 * and send a stack.
 */
forwardConsoleToOtel();

/**
 * The boot sequence's own logger.
 *
 * Each capability announces itself with `on` as a field rather than only in a
 * sentence, which is what the comments below have been asking for all along: a
 * deployment that believes it is sponsoring transactions, or warning
 * borrowers, and is not looks exactly like one whose upstream is down, and the
 * two are fixed in different places. As a field, "which capabilities were off
 * on this deploy" is a query.
 */
const boot = logger("boot");

const config = readConfig();
const port = Number(process.env.PORT ?? 8787);

/*
 * Before anything else, and before the server can answer.
 *
 * A failure here ends the process rather than serving against a schema the code
 * does not match. On a rolling deploy that leaves the previous container taking
 * traffic, which is the right outcome: the old code and the old schema agree.
 */
await applyMigrations(config.databaseUrl);
boot.info("migrations up to date");

/*
 * Whether anything is watching, said out loud.
 *
 * The same reason the relayer, Jupiter's tier and the Pyth feed each announce
 * themselves: a deployment that believes it is reporting telemetry and is not
 * looks exactly like one whose collector is down, and those two are fixed in
 * different places and by different people. The SDK itself started before this
 * line — before `index.ts` was even imported — so this reports a fact rather
 * than deciding one.
 */
const telemetry = telemetryEndpoint();
boot.info(
  { on: telemetry !== null, ...(telemetry === null ? {} : { endpoint: telemetry }) },
  telemetry === null ? "telemetry off (OTEL_EXPORTER_OTLP_ENDPOINT unset)" : "telemetry on",
);

await syncConfiguredCatalog(config);

/* Who is using the app right now, so position-sync can be quick for them alone. */
const here = presence();
const authDeps = buildAuthDeps(config);
/* When a linked wallet was last looked at, which sets how often the jobs read it. See `jobs/tiers.ts`. */
const viewed = viewedRecorder(authDeps.db);
const walletsLog = logger("wallets");
const auth = {
  ...authDeps,
  onSeen: here.seen,
  onViewed: (wallet: string) =>
    void viewed(wallet).catch((err: unknown) =>
      walletsLog.warn({ err }, "couldn't record a linked wallet as viewed"),
    ),
};
const deps = buildDeps(config);
/*
 * The relayer, if one is configured. Built here because loading a key is async.
 *
 * Its address is logged so whoever deploys knows which wallet to fund — a
 * silent relayer that cannot pay looks exactly like one that is switched off.
 */
const relay =
  config.relayerSecretKey === undefined
    ? undefined
    : { signer: await keypairRelaySigner(config.relayerSecretKey), builds: inMemoryBuilds() };
boot.info(
  /* `payer` is our own hot wallet, not a user's, and naming it is the point:
     a relayer nobody funded looks exactly like one that is switched off. */
  { on: relay !== undefined, ...(relay === undefined ? {} : { payer: relay.signer.address }) },
  relay === undefined
    ? "sponsorship off (RELAYER_SECRET_KEY unset); stock trades are refused, sends pay their own network costs"
    : "sponsorship on",
);
/* The rate every trade turns on, and where the money goes, so neither has to
   be inferred. `collector` is our own relayer account, as `payer` above. */
boot.info(
  {
    bps: config.tradingFeeBps,
    ...(relay === undefined ? { collected: false } : { collected: true, collector: relay.signer.address }),
  },
  relay === undefined ? "trading fee set, but no trades without a relayer" : "trading fee collected",
);
// Which Jupiter tier the rate limits in the logs below belong to.
boot.info(
  {
    keys: config.jupiterApiKeys.length,
    host: config.jupiterApiKeys.length === 0 ? "lite-api.jup.ag" : "api.jup.ag",
  },
  config.jupiterApiKeys.length === 0
    ? "jupiter keyless (JUPITER_API_KEYS unset); free tier"
    : "jupiter keys rotated per request",
);

/*
 * Which feed the quote path is actually checked against, for the same reason as
 * the two above. The issuer's feed freezes at the close, so a deployment that
 * believes it reads Pyth and does not would refuse orders all weekend without
 * anything saying why.
 */
boot.info(
  { pyth: config.pythApiKey !== undefined },
  config.pythApiKey === undefined
    ? "reference feed is the issuer's only (PYTH_API_KEY unset); it stops advancing at the closing bell"
    : "reference feed is Pyth, with the issuer's as fallback",
);

/*
 * The same shape as the relayer above, and for the same reason: a capability
 * that is off should say so at boot. A deployment that believes it is warning
 * borrowers and is not is worse than one that never claimed to.
 */
const notifier =
  config.resendApiKey === undefined
    ? loggingNotifier()
    : resendNotifier({ apiKey: config.resendApiKey, from: config.notifyFrom });
boot.info(
  { emailed: config.resendApiKey !== undefined },
  config.resendApiKey === undefined
    ? "loan alerts in-app only (RESEND_API_KEY unset); nothing is emailed"
    : "loan alerts emailed",
);

/*
 * Funding from any chain, if Relay is configured.
 *
 * One dependency now rather than four. The treasury and its three keys are
 * gone: a refund goes back to the wallet that sent the deposit, which is
 * correct by construction once every deposit comes from a connected wallet,
 * and nothing we hold has to receive one.
 *
 * Absent a key the routes are not mounted, `/v1/money/fund/sources` 404s, and
 * the interface hides the method — the same way sponsorship degrades when
 * RELAYER_SECRET_KEY is unset.
 */
const fund =
  config.relayApiKey === undefined
    ? (boot.info({ on: false }, "funding off (RELAY_API_KEY unset); add cash from another chain is hidden"),
      undefined)
    : {
        relay: createRelayClient({ apiKey: config.relayApiKey }),
        store: createFundingStore(auth.db),
        minimumUsd: config.fundMinimumUsd,
        fee: { bps: config.depositFeeBps, recipient: config.depositFeeRecipient },
        webhookSecret: config.relayApiKey,
      };
if (fund !== undefined) {
  boot.info({ on: true, minimumUsd: config.fundMinimumUsd }, "funding on, refunds to the sending wallet");
  /* Where deposit fees go, said once, because Relay holds them until somebody
     claims them. `recipient` is one of our own accounts, not a user's. */
  const depositFeeOn = config.depositFeeRecipient !== undefined && config.depositFeeBps !== 0;
  boot.info(
    {
      on: depositFeeOn,
      bps: config.depositFeeBps,
      ...(config.depositFeeRecipient === undefined ? {} : { recipient: config.depositFeeRecipient }),
    },
    depositFeeOn
      ? "deposit fee charged on anything but Circle USDC, credited by Relay"
      : "deposit fee off (DEPOSIT_FEE_RECIPIENT unset or DEPOSIT_FEE_BPS 0); no deposit is charged",
  );
}

const read = buildReadDeps(auth.db, deps, config, relay, fund);

/*
 * The jobs' own chain readers, over the public endpoints in turn, so the
 * priority endpoint is left for what a person waits on. See `backgroundDeps`.
 */
const jobs = backgroundDeps(deps, config);
const jobRead = buildReadDeps(auth.db, jobs.deps, config, relay, fund);
boot.info(
  { lane: jobs.lane === null ? "priority" : "public", endpoints: jobs.lane?.urls.length ?? 1 },
  jobs.lane === null
    ? "background jobs read the priority RPC (SOLANA_PUBLIC_RPC_URLS set empty)"
    : "background jobs read public RPCs in turn",
);
// Read no more: program scans go to the public endpoints with everything else that is not urgent.
if (process.env["SOLANA_SCAN_RPC_URL"]) {
  boot.warn("SOLANA_SCAN_RPC_URL is no longer read; program scans go to SOLANA_PUBLIC_RPC_URLS");
}

/**
 * When a job first runs. Offsets, so a deploy does not have every job read
 * every wallet in the same second: that is what the node refused, every call,
 * for the first minute after the Earn deploy (22 October 2026). A pass whose
 * own calls the lane refused waits longer before the next (see `strain.ts`).
 */
const jobClock = (startAfterMs: number): EveryDeps => ({ startAfterMs });

/**
 * The background half of the system, and the whole of it. This is the only
 * thing that writes a stock row or a position: no request does, so the same
 * read twice cannot produce two different answers.
 *
 * It runs inside the API because the API is a long-running server. There is no
 * worker process — one was planned and never built, and the package that held
 * its job plan was deleted rather than left to describe a system that does not
 * exist — and no serverless cron, because this is not deployed as functions.
 *
 * | Job                    | Cadence | Writes                                                                        |
 * | ---------------------- | ------- | ----------------------------------------------------------------------------- |
 * | `prices`               | 20s     | `price_bar`, and it fills the shared price board                              |
 * | `price-bar-prune`      | 6h      | deletes minute bars past thirty days                                          |
 * | `stocks`               | 6h      | `instrument`, `token`, `multiplier_event`                                     |
 * | `position-sync`        | 10s     | `lot`, `position`, `activity` (dividends too); `disposal` written and deleted |
 * | `wallet-events`        | 30s     | `activity`, for SOL and USDC transfers                                        |
 * | `funding-poll`         | 60s     | `funding_intent`, Relay's verdict on a deposit; only when Relay is configured |
 * | `portfolio-snapshot`   | 1h      | `portfolio_snapshot`                                                          |
 * | `snapshot-retry`       | 5m      | `portfolio_snapshot`, for accounts the hour's pass missed, within that hour   |
 * | `loan-watch`           | 5m      | `loan_alert`, `activity`, and an email                                        |
 * | `link-challenge-prune` | 24h     | deletes wallet-link challenges past a day                                     |
 *
 * The two per-wallet jobs tick at those intervals but read almost nothing on
 * most of them: the chain tells them which wallets moved, and a wallet nobody
 * has said anything about is read once a sweep. The jobs that read the chain
 * do it over public endpoints in turn, and start at different offsets after
 * boot (`jobClock`).
 *
 * One job the design called for is not here: a poller for Jupiter trigger
 * orders. Trigger orders are not built, and `gateExecution` turns the decision
 * that would create one into a refusal rather than a queue nobody watches.
 *
 * The other, a price cache, arrived as `prices` plus `CachedPriceBoard`
 * between them. The board holds every price lookup in the server, collects the
 * misses of callers who arrive together into one request, and serves an entry
 * past its window while replacing it behind the reader; `prices` keeps the two
 * sets somebody is about to want — holdings and the featured shelf — already
 * in it. So no read blocks on Jupiter for a price anyone has looked at lately,
 * and what the server spends no longer grows with the number of accounts.
 */
/**
 * Twenty seconds, which is not a refresh rate — it is a promise that nothing
 * anybody is about to read has gone cold.
 *
 * `CachedPriceBoard` serves an entry for a minute past its window while
 * replacing it behind the reader, so this tick only has to land inside that
 * minute; at twenty seconds it can miss two passes and still have nobody wait.
 * Running it as fast as the five-second freshness window would be fifteen
 * requests a minute instead of three, and buy nothing, because a reader who
 * finds a price four seconds old is not blocked by it.
 *
 * One request covers it: the featured shelf is 41 mints and holdings are few.
 * A pass says nothing unless the set changed size — at this cadence a line
 * every twenty seconds would bury the jobs that matter.
 *
 * The same answer is recorded as `price_bar`, the only history of a price the
 * system keeps (ADR 0016). That is why this pass names an age and waits for
 * it, where a reader would take the stale entry: a sample is stamped with the
 * moment it is written, so it has to have been true then. It costs no extra
 * request — a pass at this cadence finds every entry past its window anyway.
 */
let warmed = -1;
every("prices", 20_000, async () => {
  const s = await warmPrices(auth.db, {
    supportedStocks: read.instruments.supportedStocks,
    prices: deps.prices,
    ask: { maxAgeMs: RECORD_MAX_AGE_MS },
  });
  await recordPriceBars(auth.db, s.board, new Date());
  if (s.mints === warmed) return null;
  warmed = s.mints;
  return `${s.priced}/${s.mints} mints warm and recorded`;
});

/**
 * Six hours, because a minute bar thirty days old is no worse at thirty days
 * and six hours. Quiet when there was nothing to drop.
 */
every(
  "price-bar-prune",
  6 * 60 * 60 * 1000,
  async () => {
    const dropped = await prunePriceBars(auth.db, new Date());
    return dropped === 0 ? null : `${dropped} minute bars past thirty days dropped`;
  },
  jobClock(90_000),
);

/**
 * Once a day. A notification is news, and news past ninety days is history,
 * which Activity already keeps. Quiet when there was nothing to drop.
 */
every(
  "notification-prune",
  24 * 60 * 60 * 1000,
  async () => {
    const dropped = await pruneNotifications(auth.db, new Date());
    return dropped === 0 ? null : `${dropped} notifications past ninety days dropped`;
  },
  jobClock(150_000),
);

/**
 * Once a day. A challenge to link a wallet is good for ten minutes and read by
 * nothing once used; a day of them is plenty to look back on. Quiet when there
 * was nothing to drop.
 */
every(
  "link-challenge-prune",
  24 * 60 * 60 * 1000,
  async () => {
    const dropped = await pruneLinkChallenges(auth.db, new Date());
    return dropped === 0 ? null : `${dropped} wallet-link challenges past a day dropped`;
  },
  jobClock(210_000),
);

every(
  "stocks",
  6 * 60 * 60 * 1000,
  async () => {
    const s = await syncStocks(auth.db, { supportedStocks: deps.supportedStocks, prices: deps.prices });
    return `${s.instruments} instruments, ${s.tokens} tokens`;
  },
  jobClock(60_000),
);

/**
 * Dividends told before they land: every listed mint read for a multiplier
 * change the issuer has written ahead of its date, and each holder told once,
 * in the feed and the inbox. Hourly, one call per hundred mints: a dividend
 * is written days ahead, and an hour late is still well before it.
 */
every(
  "dividend-notices",
  60 * 60 * 1000,
  async () => {
    const s = await watchMultiplierAnnouncements(auth.db, { chain: jobs.deps.chain }, new Date());
    return s.announced === 0 ? null : `${s.announced} announced, ${s.told} holders told`;
  },
  jobClock(150_000),
);

/*
 * What the chain tells the two per-wallet jobs, instead of their asking.
 *
 * Both jobs used to read every wallet on a timer in case something had
 * happened, and almost nothing ever had. Two kinds of subscription cover
 * between them everything either job used to poll for:
 *
 * - `logsSubscribe` on the rows of `wallet_stream` — a wallet's own address
 *   and its USDC account — which is every transaction that names either.
 * - `accountSubscribe` on the wallet's token accounts, which is the only way
 *   to hear money arrive: a transfer names the two token accounts and the
 *   sender's authority, never the recipient.
 *
 * Either notice marks the wallet for both jobs. A buy moves a token account
 * and a deposit changes what the feed should say, and a job reading a wallet
 * that turns out to have nothing new costs one pass of SQL.
 *
 * Nothing is watched when no endpoint serves subscriptions (the priority one
 * on Alchemy with the public list set empty); then both jobs poll.
 */

/**
 * How long a wallet may go unread while the node is pushing its news.
 *
 * The safety net under the subscriptions, and the whole of what the stream is
 * trusted for. A notification dropped between the node and us leaves that
 * wallet behind by this much and no more.
 */
const EVENTS_SWEEP_MS = 10 * 60_000;
const POSITIONS_SWEEP_MS = 15 * 60_000;

/**
 * How often a wallet is asked what token accounts it has.
 *
 * The one read left in `position-sync`'s steady state, so it is the one thing
 * here with a cost: a call per wallet, once per this. An account that appears
 * between two of these is not missed — opening one names its owner, so the
 * wallet's own log subscription fires and the wallet is read anyway.
 */
const ACCOUNT_DISCOVERY_MS = 10 * 60_000;

const eventsLog = logger("wallet-events");
const positionsLog = logger("position-sync");

/*
 * When the stream cannot be trusted, linked wallets are polled by how recently
 * anyone looked at them: every five minutes if viewed this week, hourly if not.
 * Loaded from the database at the start of each pass of either job.
 */
const tiers = viewedTiers();
const loadTiers = async (log: ReturnType<typeof logger>) => {
  try {
    tiers.load(await linkedViewings(auth.db));
  } catch (error) {
    /* Without it a linked wallet falls back to its job's own cadence, which
       reads it more often, not less: the cheaper mistake. */
    log.error({ err: error }, "could not read when linked wallets were last viewed");
  }
};

/* Ten seconds for a wallet whose owner has the app open, and once a minute for
   anyone else's: what decided a pass before anything was pushed, and what
   decides one again whenever the stream cannot be trusted. Linked wallets by
   their tier. */
const syncCadence = cadence({ here, idleFor: tiers.idleFor });
/* Every pass for the Mercury wallet, as before; linked wallets by their tier,
   open on screen or not, as the spec has it: a wallet's balances still move
   within seconds by position-sync, and this fallback runs when the RPC is strained. */
const eventsCadence = cadence({ here, idleMs: 30_000, idleFor: tiers.idleFor, hereReadsLinked: false });

let heldAccounts: Watch | null = null;
const eventsPushed = pushed({
  live: () => jobs.subscriptions?.live ?? false,
  blind: eventsCadence,
  sweepMs: EVENTS_SWEEP_MS,
});
const positionsPushed = pushed({
  /* Live sockets are not enough: everything subscribed to can be healthy while
     the list of what to subscribe to has gone stale, and a token account
     nothing is watching is a deposit nobody hears about. */
  live: () => (jobs.subscriptions?.live ?? false) && (heldAccounts?.current() ?? false),
  blind: syncCadence,
  sweepMs: POSITIONS_SWEEP_MS,
});
const walletChanged = (wallet: string) => {
  eventsPushed.changed(wallet);
  positionsPushed.changed(wallet);
};

const eventStreams =
  jobs.subscriptions === null
    ? null
    : watchAddresses({
        addresses: () => streamAddresses(auth.db),
        subscribe: (address, told) => jobs.subscriptions!.logsMentioning(address, told),
        told: walletChanged,
      });

const jobHistory = jobs.deps.history;
heldAccounts =
  jobs.subscriptions === null || jobHistory.tokenAccounts === undefined
    ? null
    : watchAddresses({
        addresses: () =>
          tokenAccountAddresses(auth.db, { tokenAccounts: (o) => jobHistory.tokenAccounts!(o) }),
        subscribe: (address, told) => jobs.subscriptions!.accountChanges(address, told),
        told: walletChanged,
        everyMs: ACCOUNT_DISCOVERY_MS,
      });

/**
 * Ten seconds, because that is how soon news the socket brought is acted on.
 *
 * A pass reads a wallet an account of theirs moved under, and otherwise one
 * whose sweep is due. Before, it read every wallet whose owner had the app
 * open every ten seconds and everyone else's every minute, and four reads in
 * five were ones nobody saw — each two token-program calls and a Kamino read
 * on the background lane (23 October 2026).
 *
 * A quiet pass is the common case, so only a pass that changed something or
 * failed says anything.
 */
every(
  "position-sync",
  10_000,
  async () => {
    await loadTiers(positionsLog);
    if (heldAccounts !== null) {
      try {
        await heldAccounts.refresh();
      } catch (error) {
        /* The pass still reads the chain: the accounts already watched are
           unaffected, and `current` turns the stream off if this keeps up. */
        positionsLog.error({ err: error }, "could not bring the watched token accounts up to date");
      }
    }
    const s = await syncAllPositions(auth.db, buildReconcileDeps(jobs.deps), positionsPushed);
    if (s.written === 0 && s.failed === 0) return null;
    return (
      `${s.written} rows across ${s.reconciled}/${s.wallets} wallets` +
      (s.failed > 0 ? `, ${s.failed} failed` : "")
    );
  },
  jobClock(3_000),
);

/*
 * Relay's own verdict, pulled rather than pushed.
 *
 * The webhook is the fast path and this is the same authority over a second
 * transport — so a webhook that was never enabled, or one delivery that got
 * lost, cannot leave somebody's deposit reading `submitted` for ever with
 * their money already spent. Only rows nothing has touched for ninety
 * seconds, so it never races a fill that is merely in flight.
 */
if (fund !== undefined) {
  const funding = fund;
  every(
    "funding-poll",
    60_000,
    async () => {
      const s = await pollUnsettledDeposits({ store: funding.store, relay: funding.relay });
      if (s.settled === 0 && s.failed === 0) return null;
      return `${s.settled} settled of ${s.asked} asked` + (s.failed > 0 ? `, ${s.failed} failed` : "");
    },
    jobClock(20_000),
  );
}

/**
 * Thirty seconds, because this answers "what happened" and `position-sync`
 * already answers "what do I hold". The balance a user checks is the fresh
 * one; only the row in the feed waits.
 *
 * The pass itself is cheap now: it reads a wallet the node has mentioned, and
 * otherwise one whose sweep is due. A wallet nothing happened to costs a row
 * of SQL. The clock stays at thirty seconds because that is how soon news the
 * socket brought is acted on.
 */
every(
  "wallet-events",
  30_000,
  async () => {
    await loadTiers(eventsLog);
    let watchNote = "";
    if (eventStreams !== null) {
      try {
        const w = await eventStreams.refresh();
        if (w.added > 0 || w.dropped > 0) {
          watchNote = `; watching ${w.watching} addresses, ${w.added} new, ${w.dropped} let go`;
        }
      } catch (error) {
        /* A pass that could not read its own wallets must still read the
           chain: the addresses already watched are unaffected. */
        eventsLog.error({ err: error }, "could not bring the watched addresses up to date");
      }
    }
    const s = await syncAllWalletEvents(
      auth.db,
      {
        history: jobs.deps.history,
        lendingProgram: KAMINO_LENDING_PROGRAM,
        ...(relay === undefined ? {} : { relayer: relay.signer.address }),
        ...(deps.basketProvider ? { exitOperations: deps.basketProvider } : {}),
        ...(fund === undefined ? {} : { fundingDeposits: true }),
      },
      eventsPushed,
    );
    if (s.written === 0 && s.failed === 0 && watchNote === "") return null;
    return (
      `${s.written} rows across ${s.checked}/${s.wallets} wallets` +
      (s.failed > 0 ? `, ${s.failed} failed` : "") +
      watchNote
    );
  },
  jobClock(10_000),
);

/**
 * An hour, because this is the only record of what an account used to be worth
 * and nothing can reconstruct a reading that was never taken. Everything else
 * here can catch up after an outage; this cannot.
 *
 * It runs two minutes after the process starts, so a deploy takes the current
 * hour's reading at once rather than waiting up to an hour for its first one,
 * and after position-sync's and wallet-events' first passes rather than on top
 * of them. The primary key on (user, hour) is what makes a second reading in
 * one hour safe, and an account it could not read is retried by
 * `snapshot-retry` while it is still that hour.
 *
 * `jobRead.portfolio` is built the way GET /v1/portfolio's dependencies are,
 * over the jobs' own chain readers, so the chart and the page's headline figure
 * cannot come from different books.
 */
const missed = missedSnapshots();
every(
  "portfolio-snapshot",
  60 * 60 * 1000,
  async () => {
    const now = new Date();
    const s = await snapshotAllPortfolios(auth.db, jobRead.portfolio, now);
    missed.missed(now, s.missed);
    if (s.wallets === 0) return null;
    return `${s.written}/${s.wallets} accounts` + (s.failed > 0 ? `, ${s.failed} failed` : "");
  },
  jobClock(120_000),
);

/**
 * Five minutes, and only for accounts the hour's pass could not read, while it
 * is still that hour. A reading belongs to its hour: waiting for the next pass
 * is a gap in the chart that nothing fills (five of seventeen accounts, the
 * hour after the 22 October 2026 deploy).
 */
every(
  "snapshot-retry",
  5 * 60 * 1000,
  async () => {
    const now = new Date();
    const only = missed.due(now);
    if (only === null) return null;
    const s = await snapshotAllPortfolios(auth.db, jobRead.portfolio, now, { only });
    missed.missed(now, s.missed);
    return (
      `${s.written}/${s.wallets} missed accounts taken` + (s.failed > 0 ? `, ${s.failed} still missing` : "")
    );
  },
  jobClock(7 * 60 * 1000),
);

/**
 * Five minutes, because a loan is the only thing here that can cost somebody
 * money while they are not looking.
 *
 * Slower than the other per-wallet jobs because each pass is an RPC round trip
 * per borrower, and faster than it needs to be for an ordinary market: our
 * alarm sits about 15% of collateral value short of Kamino's line, which no
 * ordinary move closes in five minutes. A move that does would have outrun any
 * cadence worth paying for.
 *
 * A quiet pass says nothing. Someone whose loan is fine does not need a line in
 * the log every five minutes, and a log that scrolls is a log nobody reads.
 */
every(
  "loan-watch",
  5 * 60 * 1000,
  async () => {
    const s = await watchAllLoans(
      auth.db,
      {
        /*
         * On the priority endpoint, not the jobs' lane: a missed liquidation
         * warning is the one failure the product cannot have, and a public
         * endpoint refusing must not be able to skip a pass. One batched read
         * per hundred loans, so it costs the allowance almost nothing.
         */
        ...read.borrow,
        notifier,
        // Kamino's record of each loan: a liquidation is sent by a bot, so only this sees it.
        loanHistory: { loans: kaminoLoans(), market: XSTOCKS_MARKET },
      },
      new Date(),
    );
    if (s.alerted === 0 && s.failed === 0 && s.liquidations === 0) return null;
    return (
      `${s.alerted} alerts across ${s.loans} loans, ${s.delivered} delivered` +
      (s.liquidations > 0 ? `, ${s.liquidations} liquidations told` : "") +
      (s.failed > 0 ? `, ${s.failed} failed` : "")
    );
  },
  // Four minutes: after the first passes of the jobs that read every wallet, not on top of them.
  jobClock(240_000),
);

/**
 * The history reader: each linked wallet's past, read back from its token
 * accounts, so its P&L can be worked out (the cost pass below costs what it reads).
 *
 * Inside the API rather than a process of its own, which is what lets it see
 * that the jobs' lane is being refused and give way: that signal is memory in
 * this process. On the public endpoints that keep full history, through its
 * own client with retries off and a budget of `HISTORY_RPC_RPS` calls a
 * second, so a refusal stops it rather than being retried at the node. It is
 * the heaviest reader there is and nobody waits on it, so it never touches the
 * priority endpoint, unless the public list is set empty.
 *
 * Five seconds between passes, each one job; a first read can run for minutes,
 * and the next pass waits for it. Starts after the other jobs' first passes.
 */
const historyBudget = budget({ rps: config.historyRps });
const historyChain = budgeted(
  jobs.lane === null
    ? new SolanaRpc({ rpcUrl: config.solanaRpcUrl, attempts: 1 })
    : new SolanaRpc({ rpcUrl: jobs.lane.urls[0]!, fetch: rotatingFetch(jobs.lane), attempts: 1 }),
  historyBudget,
);
// Its loan reads are on the jobs' lane, and paced by the same budget: one ceiling on everything it reads.
const historyLending = budgetedLending(jobs.deps.lending, historyBudget);
every(
  "history-reader",
  5_000,
  historyPass({
    db: auth.db,
    reader: {
      history: historyChain,
      listedMints: listedMints({
        db: auth.db,
        usdcMint: USDC_MINT,
        earnShareMints: async () => (await deps.earn.list()).map((v) => v.sharesMint),
      }),
      laneBusy: () => laneRefusedWithin(60_000),
      // Pledged shares are still held: an account emptied by pledging is read, not skipped.
      pledged: (owner) => pledgedByMint(historyLending, owner),
      // The Mercury wallet's Earn shares, read for shares sent in or out by hand.
      earnShareMints: async () => new Set((await deps.earn.list()).map((v) => v.sharesMint)),
    },
    // A linked wallet's loan, from Kamino's own record of it: when it opened, each pledge at its price then.
    loan: {
      lending: historyLending,
      loans: kaminoLoans(),
      market: XSTOCKS_MARKET,
      usdcMint: USDC_MINT,
      notifier,
    },
    log: logger("history"),
  }),
  jobClock(5 * 60_000),
);

/**
 * The cost pass: what the history reader found, turned into lots, so a linked
 * wallet's shares have a cost and its P&L stops saying "Calculating…".
 *
 * Its own job rather than the reader's last step, so a price source that is
 * down holds up costing and never reading. Thirty seconds between passes, one
 * wallet each; past prices from Yahoo through its own client, whose answers
 * are kept, since a past close does not change.
 */
every(
  "history-cost",
  30_000,
  costPass({
    db: auth.db,
    past: new YahooHistory(),
    board: deps.prices,
    // Earn's vaults by share token, so a linked wallet's Earn moves are read into the ledger.
    earnVaults: async () =>
      new Map(
        (await deps.earn.list()).map((v) => [
          v.sharesMint,
          { address: v.address, name: v.name, sharesDecimals: v.sharesDecimals },
        ]),
      ),
    // Earn shares sent in or out with no USDC: valued at the vault's share price that day.
    earnSharePrice: (vault, at) => sharePriceOn(deps.earn.api, vault, at),
    log: logger("history-cost"),
  }),
  jobClock(6 * 60_000),
);

serve({ fetch: createApp(() => deps, auth, read).fetch, port }, (info) => {
  boot.info({ port: info.port }, "mercury api listening");
});
