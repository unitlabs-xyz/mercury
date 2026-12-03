import { and, eq, gte, isNotNull, isNull, lt } from "drizzle-orm";
import { D, EMPTY_OPEN, replayPosition, toWire, type Decimal, type OpenPosition } from "@mercury/core";
import type { Db } from "../db/client.js";
import { activities, disposals, historyJobs, loanEvents, lots, tokens, wallets } from "../db/schema.js";
import { movementsByToken } from "../portfolio/open.js";
import { stillFollowed } from "../wallets/active.js";

/**
 * A liquidation is a sale. Kamino sold the shares to clear the debt, so the
 * money went to the debt rather than the wallet, but the shares were sold all
 * the same, at Kamino's price, and what they fetched less what they had cost
 * is realised P&L, counted with the sells'.
 *
 * What that departure realised is what Kamino took them for, less their
 * average cost just before. Position-sync takes the shares out of the
 * records, at average cost, as it does for any shares that leave, where it
 * can; where it can't, the departure is written here (see `syncTookItOut`).
 * The debt it cleared is the loan's, and Kamino's own reading of the debt
 * already shows it gone.
 *
 * Written once per liquidation, when its shares' cost is known: for a linked
 * wallet, once its past has been read and costed, since before then nothing
 * here knows what the shares cost. Until then the row waits, and P&L leaves
 * it out rather than counting the whole sale as profit. Returns the rows
 * written.
 */
export async function settleLiquidations(db: Db, walletId: string): Promise<number> {
  const [wallet] = await db
    .select({
      userId: wallets.userId,
      isPrimary: wallets.isPrimary,
      // When it was first followed: the row outlives an unlink, and linking again resets `linked_at`, not this.
      firstFollowed: wallets.createdAt,
      costedAt: historyJobs.costedAt,
    })
    .from(wallets)
    .leftJoin(historyJobs, eq(historyJobs.walletId, wallets.id))
    .where(eq(wallets.id, walletId))
    .limit(1);
  if (wallet === undefined) return 0;
  /*
   * A linked wallet's lots are complete only once its past is costed: by
   * `costed_at`, which linking again keeps, not the job's status, which it
   * sets back to queued while the gap is read.
   */
  const costedAt = wallet.costedAt ?? null;
  if (!wallet.isPrimary && costedAt === null) return 0;

  const open = await db
    .select({
      id: loanEvents.id,
      usdAmount: loanEvents.usdAmount,
      tokensRaw: loanEvents.tokensRaw,
      occurredAt: loanEvents.occurredAt,
      tokenId: tokens.id,
      instrumentId: tokens.instrumentId,
    })
    .from(loanEvents)
    // The feed row names the stock's mint; the ledger row names only its ticker.
    .innerJoin(activities, and(eq(activities.refTable, "loan_event"), eq(activities.refId, loanEvents.id)))
    .innerJoin(tokens, eq(tokens.mint, activities.mint))
    .where(
      and(
        eq(loanEvents.walletId, walletId),
        eq(loanEvents.kind, "liquidation"),
        isNull(loanEvents.realisedPnlUsd),
        isNotNull(loanEvents.usdAmount),
        isNotNull(loanEvents.tokensRaw),
      ),
    );

  let written = 0;
  for (const l of open) {
    const seized = BigInt(l.tokensRaw!);
    if (seized <= 0n) continue;
    const held = await heldBefore(db, walletId, l.tokenId, l.occurredAt);
    const realised = liquidationPnl(D(l.usdAmount!), seized, held);
    if (realised === null) continue;
    const leaves =
      !wallet.isPrimary &&
      !(await syncTookItOut(
        db,
        { walletId, tokenId: l.tokenId },
        l.occurredAt,
        wallet.firstFollowed,
        costedAt!,
      ));
    const kept = await db.transaction(async (tx) => {
      // Unlinked since this pass began: frozen as it was, as every job's writes are.
      if (!(await stillFollowed(tx, walletId))) return false;
      const [settled] = await tx
        .update(loanEvents)
        .set({ realisedPnlUsd: toWire(realised) })
        .where(and(eq(loanEvents.id, l.id), isNull(loanEvents.realisedPnlUsd)))
        .returning({ id: loanEvents.id });
      // Settled already, by a pass that got here first: its departure was written with it.
      if (settled === undefined || !leaves) return true;
      await tx.insert(disposals).values({
        userId: wallet.userId,
        walletId,
        tokenId: l.tokenId,
        instrumentId: l.instrumentId,
        tokenQty: seized,
        shares: toWire(held.shares.mul(D(seized.toString())).div(D(held.tokenQty.toString()))),
        kind: "chain",
        occurredAt: l.occurredAt,
        // Counted on the loan's row (`loan_event.realised_pnl_usd`), so not here as well.
        realisedPnlUsd: null,
      });
      return true;
    });
    if (kept) written += 1;
  }
  return written;
}

/**
 * How long after a liquidation position-sync is taken to have seen the shares
 * go: its sweep is every fifteen minutes, with room for a slow pass.
 */
const SYNC_SEES_WITHIN_MS = 60 * 60_000;

/**
 * Whether position-sync already took a linked wallet's liquidated shares out
 * of the records. It writes a departure when it sees the chain hold less, but
 * only while the wallet is followed and its past not yet costed: before the
 * wallet was first followed the shares had gone before anything looked, and
 * once costed the departures are the reader's, which never sees a liquidation
 * (it doesn't touch the wallet's own account). Outside that, the shares would
 * stay in the lots and average into the next buy, so the liquidation writes
 * its own departure, dated when Kamino sold them.
 *
 * Within it, decided by what position-sync wrote rather than by the clock: a
 * departure of the stock it recorded soon after the liquidation. The moment
 * of costing is when the cost pass began, not when it committed, and a
 * liquidation near it may or may not have been seen first; the record says
 * which. A departure it netted with other moves (shares out beside the
 * liquidation) still counts as having taken them out.
 */
async function syncTookItOut(
  db: Db,
  owner: { readonly walletId: string; readonly tokenId: string },
  at: Date,
  firstFollowed: Date,
  costedAt: Date,
): Promise<boolean> {
  if (at < firstFollowed || at.getTime() >= costedAt.getTime() + SYNC_SEES_WITHIN_MS) return false;
  const [seen] = await db
    .select({ id: disposals.id })
    .from(disposals)
    .where(
      and(
        eq(disposals.walletId, owner.walletId),
        eq(disposals.tokenId, owner.tokenId),
        eq(disposals.kind, "transfer_out"),
        gte(disposals.occurredAt, at),
        lt(disposals.occurredAt, new Date(at.getTime() + SYNC_SEES_WITHIN_MS)),
      ),
    )
    .limit(1);
  return seen !== undefined;
}

/**
 * What a liquidation realised: what Kamino took the tokens for, less their
 * share of the cost, at average cost, as a sell's realised P&L is (and, like
 * it, before fees, which are counted on their own).
 *
 * Null when more was taken than the records held a cost for: some arrived by
 * a path nobody witnessed, and there is no honest figure, which is the rule
 * a sell follows too.
 */
export const liquidationPnl = (
  proceedsUsd: Decimal,
  seizedRaw: bigint,
  held: { readonly tokenQty: bigint; readonly costUsd: Decimal },
): Decimal | null => {
  if (seizedRaw <= 0n || seizedRaw > held.tokenQty) return null;
  const cost = held.costUsd.mul(D(seizedRaw.toString())).div(D(held.tokenQty.toString()));
  return proceedsUsd.sub(cost);
};

/**
 * The wallet's tokens of one stock just before a moment, and what they cost:
 * every lot acquired and every disposal made before it, replayed at average
 * cost. By when each happened rather than when it was recorded, because a
 * linked wallet's lots are recorded when its past is read, long after.
 */
export async function heldBefore(db: Db, walletId: string, tokenId: string, at: Date): Promise<OpenPosition> {
  const [lotRows, disposalRows] = await Promise.all([
    db
      .select()
      .from(lots)
      .where(and(eq(lots.walletId, walletId), eq(lots.tokenId, tokenId), lt(lots.acquiredAt, at))),
    db
      .select()
      .from(disposals)
      .where(
        and(eq(disposals.walletId, walletId), eq(disposals.tokenId, tokenId), lt(disposals.occurredAt, at)),
      ),
  ]);
  const moves = movementsByToken(
    lotRows.map((l) => ({
      id: l.id,
      tokenId: l.tokenId,
      tokenQty: l.tokenQty,
      shares: l.shares,
      unitCostUsd: l.unitCostUsd,
      referencePriceUsd: l.referencePriceUsd,
      feeUsd: l.feeUsd,
      acquiredAt: l.acquiredAt,
      recordedAtUs: l.acquiredAt.getTime() * 1000,
      isEstimated: l.isEstimated,
    })),
    disposalRows.map((d) => ({
      id: d.id,
      tokenId: d.tokenId,
      tokenQty: d.tokenQty,
      recordedAtUs: d.occurredAt.getTime() * 1000,
    })),
  ).get(tokenId);
  return moves === undefined ? EMPTY_OPEN : replayPosition(moves);
}
