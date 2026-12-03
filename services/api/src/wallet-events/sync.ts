import { and, eq } from "drizzle-orm";
import { logger } from "../log/index.js";
import { USDC_MINT, type ChainHistory, type SignatureRef } from "@mercury/chain";
import type { Db } from "../db/client.js";
import {
  activities,
  basketAccounts as basketAccounts_,
  users,
  walletStreams,
  wallets,
} from "../db/schema.js";
import { movementsIn, type Movement } from "./movements.js";
import { walkStream } from "./walk.js";
import { reconcileBasketExits } from "../baskets/glider/reconcile.js";
import { reconcileFundingDeposits } from "../funding/enrich.js";
import { notifyFor } from "../notify/inbox.js";
import type { ManagedBasketOperation } from "@mercury/types";
import { followed } from "../wallets/active.js";

const log = logger("wallet-events");

export interface WalletEventsDeps {
  readonly history: ChainHistory;
  /** Kamino's lending program, so a loan is not written here as a cash transfer. */
  readonly lendingProgram: string;
  /**
   * The relayer's address, when sponsorship is on, so the rent a sponsored
   * transfer repays is not recorded as money sent. See `MovementContext`.
   */
  readonly relayer?: string | undefined;
  readonly exitOperations?: {
    operation(portfolioId: string, operationId: string): Promise<ManagedBasketOperation>;
  };
  /**
   * Name the deposits that landed, on the rows this pass just wrote.
   *
   * Here rather than in the webhook because Relay reports `success` the moment
   * it fills, which is before this has looked at the chain — so enrichment
   * from the webhook almost always finds no row. Optional so a test of the
   * walk itself does not have to care. See funding/enrich.ts.
   */
  readonly fundingDeposits?: boolean;
  /** The clock, for tests. A pass's "now" decides which money is news. */
  readonly now?: () => Date;
}

export interface EventsSummary {
  readonly wallets: number;
  readonly checked: number;
  readonly failed: number;
  /** Activity rows actually inserted. Zero on a pass that found nothing new. */
  readonly written: number;
}

/** A money column is numeric(38,18); a Decimal goes in at full scale or not at all. */
const fixed = (v: { toFixed: (dp: number) => string }): string => v.toFixed(18);

interface Advance {
  readonly address: string;
  readonly cursor: string;
}

/** How often a wallet with no USDC account is asked for one anyway. See `syncWallet`. */
const LOOKUP_EVERY_MS = 10 * 60_000;

/**
 * How old a movement can be and still be news. A known wallet's new token
 * stream is backfilled (see `shouldBackfill`), and its history is recorded but
 * not announced: a deposit from last month is not something that just happened.
 */
const NEWS_WITHIN_MS = 24 * 60 * 60_000;

/** When each wallet was last asked for its USDC account, by wallet id. This process only. */
const lookedUp = new Map<string, number>();

const lookupDue = (walletId: string): boolean => {
  const at = lookedUp.get(walletId);
  return at === undefined || Date.now() - at >= LOOKUP_EVERY_MS;
};

/**
 * One wallet's pass over both its streams.
 *
 * Throws on any failure, which the caller counts and moves past. Nothing is
 * written and no cursor moves, so the next pass retries the same window — free,
 * because the unique index absorbs anything already recorded.
 */
async function syncWallet(
  db: Db,
  deps: WalletEventsDeps,
  userId: string,
  walletId: string,
  address: string,
  kind: "privy_embedded" | "external" = "privy_embedded",
): Promise<number> {
  // The link this pass reads for: written for only if the wallet is still linked, by the same link, at the end.
  const [link] = await db
    .select({ linkedAt: wallets.linkedAt })
    .from(wallets)
    .where(and(eq(wallets.id, walletId), followed));
  if (link === undefined) return 0;
  const existing = await db.select().from(walletStreams).where(eq(walletStreams.walletId, walletId));
  const byAddress = new Map(existing.map((s) => [s.address, s]));

  // The wallet's own address finds native SOL, and the transaction that creates
  // the USDC account. Its USDC account finds every transfer after that one.
  if (!byAddress.has(address)) {
    // onConflictDoNothing: two overlapping passes racing to discover the same
    // stream must not fail a wallet that is perfectly healthy.
    await db.insert(walletStreams).values({ walletId, address }).onConflictDoNothing();
    byAddress.set(address, { walletId, address, cursor: null, checkedAt: null });
  }

  // Whether the wallet predates this pass — read from `existing`, so from the
  // database as it stood *before* the own-row insert above, not from the
  // wallet's own stream's cursor. Those are not the same thing: a Privy
  // wallet is created off-chain, so its own address can have zero signature
  // history for any number of passes, and the first thing to ever touch it is
  // often the very deposit that creates its USDC account. On that pass, the
  // wallet's own cursor is still null going in — it only becomes non-null
  // once this pass's own walk sets it — so testing the cursor would baseline
  // the ATA on exactly the pass that needs it backfilled. Whether the row
  // already existed does not have that problem: it is fixed before either
  // stream is walked.
  //
  // A linked wallet is different: it arrives with years of history, all of it
  // from before Mercury followed it, and none of it is to be backfilled. The
  // own row above is written outside this pass's transaction, so a first pass
  // that failed partway would leave it behind, and the next pass would take
  // the wallet as known and backfill its USDC account from the start. So a
  // linked wallet is known only once a pass over it has committed, which is
  // when its own stream gets `checkedAt`.
  const ownBefore = existing.find((r) => r.address === address);
  const walletKnownBefore = kind === "external" ? ownBefore?.checkedAt != null : ownBefore !== undefined;

  // A token stream with no cursor, on a wallet that already existed before
  // this pass, can only be a stream discovered after the wallet became known:
  // on the wallet's very first pass every stream starts with a null cursor,
  // own address included, and `walletKnownBefore` is what keeps that case
  // baselined rather than backfilled. See §8 of the design doc.
  const shouldBackfill = (s: { address: string; cursor: string | null }): boolean =>
    s.address !== address && s.cursor === null && walletKnownBefore;

  const walkOf = (stream: { address: string; cursor: string | null }) =>
    walkStream(deps.history, stream.address, stream.cursor, {
      backfill: shouldBackfill(stream),
      // Identifies the stream in a page-cap error without the address itself
      // — never the address, never logged. Not "its USDC stream": §9 expects
      // a stock token account to arrive the same way later, as a row rather
      // than a migration, and it would not be USDC.
      label: stream.address === address ? "the wallet's own stream" : "a token stream",
    });

  // The wallet's own stream first: whether it moved is what says a USDC
  // account may have appeared.
  const own = byAddress.get(address)!;
  const ownWalk = await walkOf(own);
  const ownMoved = ownWalk.newestSignature !== null && ownWalk.newestSignature !== own.cursor;

  const hasTokenStream = [...byAddress.keys()].some((a) => a !== address);
  if (!hasTokenStream && (!walletKnownBefore || ownMoved || lookupDue(walletId))) {
    // Stored once found: once discovered the address never changes. Nothing
    // before that account existed is missed — there was nothing to find — but
    // anything that lands between its creation and its discovery here is not
    // caught by the wallet's own stream, which is why a stream discovered on
    // an already-known wallet gets backfilled below rather than baselined.
    //
    // Asked on the wallet's first pass, when its own address has moved, and
    // every ten minutes. The transaction that opens an associated account
    // names its owner, so the wallet's own stream moves with it; the ten
    // minutes are for an account opened some other way. Asked every pass, it
    // was a token-account read every thirty seconds for each wallet with no
    // cash yet (23 October 2026).
    lookedUp.set(walletId, Date.now());
    for (const account of await deps.history.tokenAccountsFor(address, USDC_MINT)) {
      if (byAddress.has(account)) continue;
      await db.insert(walletStreams).values({ walletId, address: account }).onConflictDoNothing();
      byAddress.set(account, { walletId, address: account, cursor: null, checkedAt: null });
    }
  }

  const found = new Map<string, SignatureRef>();
  const advances: Advance[] = [];

  for (const stream of byAddress.values()) {
    const walk = stream.address === address ? ownWalk : await walkOf(stream);
    for (const sig of walk.signatures) found.set(sig.signature, sig);
    if (walk.newestSignature !== null) {
      advances.push({ address: stream.address, cursor: walk.newestSignature });
    }
  }

  // Oldest first. Not for crash safety — the insert below is one statement in
  // one transaction, so a crash rolls it all back whole — but for a
  // deterministic, readable insert order across both streams. Slot orders;
  // the signature settles a tie.
  const ordered = [...found.values()].sort((a, b) =>
    a.slot === b.slot ? a.signature.localeCompare(b.signature) : a.slot - b.slot,
  );

  // One query, not one per transaction: a wallet has at most a handful of
  // these and most have none.
  const basketAccounts = new Map(
    (
      await db
        .select({ address: basketAccounts_.address, portfolioId: basketAccounts_.portfolioId })
        .from(basketAccounts_)
        .where(eq(basketAccounts_.userId, userId))
    ).map((row) => [row.address, row.portfolioId]),
  );

  // The person's wallets, by address: dollars between two of them are a move, not money in or out.
  const mine = await db
    .select({ address: wallets.address, label: wallets.label, isPrimary: wallets.isPrimary })
    .from(wallets)
    .where(and(eq(wallets.userId, userId), followed));
  const self = mine.find((w) => w.address === address);
  const ownWallets = new Map(mine.filter((w) => w.address !== address).map((w) => [w.address, w]));

  const moved: Movement[] = [];
  const now = deps.now?.() ?? new Date();
  for (const sig of ordered) {
    const tx = await deps.history.transaction(sig.signature);
    // Stopping costs a retry. Skipping would advance a cursor past a movement
    // and lose it permanently.
    if (tx === null) throw new Error(`transaction ${sig.signature} could not be read`);
    moved.push(
      ...movementsIn(tx, {
        wallet: address,
        now,
        lendingProgram: deps.lendingProgram,
        basketAccounts,
        ownWallets,
        ...(self === undefined ? {} : { self }),
        ...(deps.relayer === undefined ? {} : { relayer: deps.relayer }),
      }),
    );
  }

  return db.transaction(async (tx) => {
    /*
     * Still followed, by the link this pass began under, with a share lock
     * that makes an unlink wait for this write. Unlinked since, its feed and
     * inbox stay as they were. Unlinked and linked again since, its streams
     * were reset to start from the new link, and this pass's old cursors
     * written onto them would read months of gap as already seen.
     */
    const [still] = await tx
      .select({ linkedAt: wallets.linkedAt })
      .from(wallets)
      .where(and(eq(wallets.id, walletId), followed))
      .for("share");
    if (still === undefined || still.linkedAt?.getTime() !== link.linkedAt?.getTime()) return 0;
    let written = 0;
    if (moved.length > 0) {
      const inserted = await tx
        .insert(activities)
        .values(
          moved.map((m) => ({
            userId,
            walletId,
            kind: m.kind,
            occurredAt: m.occurredAt,
            title: m.title,
            subtitle: m.subtitle,
            amountUsd: m.amountUsd === null ? null : fixed(m.amountUsd),
            ...(m.basketPortfolioId === undefined ? {} : { basketPortfolioId: m.basketPortfolioId }),
            txSignature: m.signature,
            mint: m.mint,
          })),
        )
        .onConflictDoNothing({
          target: [activities.walletId, activities.txSignature, activities.mint],
        })
        .returning({
          id: activities.id,
          kind: activities.kind,
          occurredAt: activities.occurredAt,
          txSignature: activities.txSignature,
        });
      written = inserted.length;

      // A move between the person's own wallets is never news: they made it.
      const moves = new Set(moved.filter((m) => m.ownMove === true).map((m) => m.signature));
      await notifyFor(
        tx,
        userId,
        inserted
          .filter(
            (r) =>
              r.kind === "transfer_in" &&
              !moves.has(r.txSignature ?? "") &&
              now.getTime() - r.occurredAt.getTime() < NEWS_WITHIN_MS,
          )
          .map((r) => ({ activityId: r.id, kind: "money_in" as const })),
      );
    }

    // Only now. A cursor that moved before its rows were committed would step
    // over them on the next pass.
    //
    // Every stream walked this pass gets `checkedAt` — that column answers
    // "when did we last look," and a stream with nothing new was still
    // looked at. Only a stream with a newer position gets its `cursor` moved.
    const cursorByAddress = new Map(advances.map((a) => [a.address, a.cursor]));
    for (const streamAddress of byAddress.keys()) {
      const cursor = cursorByAddress.get(streamAddress);
      await tx
        .update(walletStreams)
        .set({ checkedAt: now, ...(cursor === undefined ? {} : { cursor }) })
        .where(and(eq(walletStreams.walletId, walletId), eq(walletStreams.address, streamAddress)));
    }
    return written;
  });
}

export interface EventsOptions {
  /** Whether a wallet is read this pass. All of them when left out. See `jobs/pushed.ts`. */
  readonly due?: (address: string) => boolean;
  /** Told each wallet read, whether or not it could be. */
  readonly read?: (address: string) => void;
}

/**
 * Turn every account's recent history into activity rows.
 *
 * One wallet failing does not stop the rest, as `position-sync` already does.
 * A wallet we cannot read is a wallet whose feed stays where it was — behind
 * but right — which is the correct answer when an upstream is down.
 *
 * Which wallets a pass reads is the caller's to decide, as it is for
 * `position-sync`: a wallet the node has said something about, and otherwise
 * one the sweep is due. `wallets` in the summary counts the pass's own work,
 * so a quiet pass reports the handful it looked at rather than everyone on the
 * books.
 */
export async function syncAllWalletEvents(
  db: Db,
  deps: WalletEventsDeps,
  opts: EventsOptions = {},
): Promise<EventsSummary> {
  const all = await db
    .select({ userId: users.id, walletId: wallets.id, address: wallets.address, kind: wallets.kind })
    .from(wallets)
    .innerJoin(users, eq(users.id, wallets.userId))
    .where(followed);
  const rows = opts.due === undefined ? all : all.filter((r) => opts.due!(r.address));

  let checked = 0;
  let failed = 0;
  let written = 0;

  for (const row of rows) {
    /* Before the pass, not after it: a wallet whose read failed has still been
       read, and marking it either way is what stops a wallet the node keeps
       refusing from being retried every pass for ever. */
    opts.read?.(row.address);
    try {
      written += await syncWallet(db, deps, row.userId, row.walletId, row.address, row.kind);
      checked += 1;
    } catch (error: unknown) {
      failed += 1;
      // The user, never the address: an address in a log is a person's
      // holdings in a log.
      log.error({ userId: row.userId, err: error }, "wallet pass failed");
    }
  }

  if (deps.fundingDeposits === true) {
    try {
      /* Counted with the rest: a named deposit is a row that changed. One
         reconciler failing must not fail the pass, as below. */
      written += await reconcileFundingDeposits(db);
    } catch (error) {
      log.error({ err: error }, "funding-deposit reconciliation pass failed");
    }
  }

  if (deps.exitOperations) {
    try {
      const exits = await reconcileBasketExits(db, {
        history: deps.history,
        operation: (portfolioId, operationId) => deps.exitOperations!.operation(portfolioId, operationId),
      });
      written += exits.recorded;
    } catch (error) {
      log.error({ err: error }, "basket-exit reconciliation pass failed");
    }
  }

  return { wallets: rows.length, checked, failed, written };
}
