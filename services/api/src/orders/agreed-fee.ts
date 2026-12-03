import { D, Decimal } from "@mercury/core";

/**
 * The Mercury fee an order keeps, once a transaction is built for it: what
 * its fill must have paid to be recorded (`confirmOrder`).
 *
 * The lowest of the builds handed out for it while it waits to be signed, not
 * the last one's. A sell's fee is taken on what the shares fetch, which each
 * build quotes afresh, so an earlier build signed while a later one was made
 * paid a fraction of a cent less than the last, and was refused though it
 * paid what it was built to. Each build's fee is a figure the server offered,
 * so the check stays exact against one of them: a transaction edited to pay
 * less than any still fails. A build that never left (a re-quote that moved
 * too far sets the order back to pending, fee and all) starts afresh.
 */
export const agreedFee = (
  order: { readonly status: string; readonly mercuryFeeUsd: string | null },
  thisBuild: Decimal,
): Decimal =>
  order.status === "executing" && order.mercuryFeeUsd !== null
    ? Decimal.min(D(order.mercuryFeeUsd), thisBuild)
    : thisBuild;
