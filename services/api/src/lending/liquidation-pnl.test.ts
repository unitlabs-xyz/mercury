import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { D } from "@mercury/core";
import { mercuryWallet, testDb } from "../db/testing.js";
import {
  activities,
  disposals,
  historyJobs,
  instruments,
  loanEvents,
  lots,
  tokens,
  users,
  wallets,
} from "../db/schema.js";
import { liquidationPnl, settleLiquidations } from "./liquidation-pnl.js";

const ME = "Phantom1111111111111111111111111111111111111";
const TSLAX = "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB";
const whole = (n: number) => BigInt(n) * 100_000_000n;
const day = (n: number) => new Date(Date.UTC(2026, 5, n));

describe("liquidationPnl", () => {
  it("is what Kamino took the shares for, less their share of the cost", () => {
    // 10 held at $2,000; Kamino took 4 for $600: they had cost $800.
    expect(liquidationPnl(D(600), whole(4), { tokenQty: whole(10), costUsd: D(2000) })!.toString()).toBe(
      "-200",
    );
  });

  it("says nothing when Kamino took more than the records hold a cost for", () => {
    expect(liquidationPnl(D(600), whole(4), { tokenQty: whole(3), costUsd: D(600) })).toBeNull();
    expect(liquidationPnl(D(600), whole(4), { tokenQty: 0n, costUsd: D(0) })).toBeNull();
  });
});

describe("settleLiquidations", () => {
  /**
   * By default the liquidation (day 5) came after the link (day 1) and before
   * the past was costed (day 6), so position-sync saw the shares go.
   */
  const seed = async (
    status: "queued" | "read" | "done",
    opts: { costedAt?: Date | null; linkedAt?: Date; firstLinkedAt?: Date; syncSawIt?: boolean } = {},
  ) => {
    const costedAt = opts.costedAt === undefined ? (status === "read" ? null : day(6)) : opts.costedAt;
    const db = await testDb();
    const [user] = await db.insert(users).values({ privyUserId: "did:privy:liquidated" }).returning();
    const userId = user!.id;
    await mercuryWallet(db, userId);
    const [w] = await db
      .insert(wallets)
      .values({
        userId,
        address: ME,
        kind: "external",
        isPrimary: false,
        linkedAt: opts.linkedAt ?? day(1),
        // The row is made at the first link and kept through an unlink; linking again resets only `linked_at`.
        createdAt: opts.firstLinkedAt ?? opts.linkedAt ?? day(1),
      })
      .returning();
    const walletId = w!.id;
    await db.insert(historyJobs).values({ walletId, userId, status, costedAt });
    const [instrument] = await db.insert(instruments).values({ ticker: "TSLA", name: "Tesla" }).returning();
    const [token] = await db
      .insert(tokens)
      .values({ instrumentId: instrument!.id, mint: TSLAX, symbol: "TSLAx", issuer: "backed", decimals: 8 })
      .returning();
    const base = { userId, walletId, tokenId: token!.id, instrumentId: instrument!.id, feeUsd: "0" };

    // Bought 10 at $200 on day 2, and 5 more at $260 on day 10, after the liquidation.
    await db.insert(lots).values([
      { ...base, tokenQty: whole(10), shares: "10", unitCostUsd: "200", acquiredAt: day(2), source: "chain" },
      { ...base, tokenQty: whole(5), shares: "5", unitCostUsd: "260", acquiredAt: day(10), source: "chain" },
    ]);
    // Position-sync took the 4 out when it saw them gone, after Kamino sold them.
    if (opts.syncSawIt ?? true)
      await db.insert(disposals).values({
        userId,
        walletId,
        tokenId: token!.id,
        instrumentId: instrument!.id,
        tokenQty: whole(4),
        shares: "4",
        kind: "transfer_out",
        occurredAt: day(5),
      });
    // Kamino sold 4 for $600 on day 5: read from the loan's history, with its feed row.
    const [liq] = await db
      .insert(loanEvents)
      .values({
        userId,
        walletId,
        kind: "liquidation",
        usdAmount: "600",
        ticker: "TSLA",
        tokensRaw: whole(4).toString(),
        debtAfterUsd: "300",
        collateralAfterUsd: "900",
        priceUsd: "150",
        originSource: "chain",
        txSignature: "Liq1",
        occurredAt: new Date(day(5).getTime() - 60_000),
      })
      .returning();
    await db.insert(activities).values({
      userId,
      walletId,
      kind: "liquidation",
      occurredAt: liq!.occurredAt,
      title: "Sold by Kamino",
      subtitle: "4 TSLA at $150.00",
      amountUsd: "600",
      refTable: "loan_event",
      refId: liq!.id,
      txSignature: "Liq1",
      mint: TSLAX,
    });
    const realised = async () =>
      (await db.select().from(loanEvents).where(eq(loanEvents.id, liq!.id)))[0]!.realisedPnlUsd;
    const departures = async () =>
      (await db.select().from(disposals).where(eq(disposals.walletId, walletId))).map((d) => ({
        kind: d.kind,
        tokenQty: d.tokenQty,
        shares: D(d.shares).toString(),
        occurredAt: d.occurredAt,
        realisedPnlUsd: d.realisedPnlUsd,
      }));
    return { db, walletId, realised, departures, liquidatedAt: liq!.occurredAt };
  };

  it("books a liquidation as a sale at Kamino's price, against the cost of the shares just before it", async () => {
    const s = await seed("done");
    expect(await settleLiquidations(s.db, s.walletId)).toBe(1);
    // $600 for 4 of 10 shares that had cost $2,000: a $200 loss. The later buy and the
    // departure position-sync wrote for it play no part.
    expect(D((await s.realised())!).toString()).toBe("-200");
  });

  it("waits while a linked wallet's past is still being costed, rather than guess", async () => {
    const s = await seed("read");
    expect(await settleLiquidations(s.db, s.walletId)).toBe(0);
    expect(await s.realised()).toBeNull();
  });

  it("takes the shares out itself once the past is costed, since position-sync leaves departures to the reader", async () => {
    // Costed on day 3, liquidated on day 5: position-sync's departure was dropped, and the reader never sees one.
    const s = await seed("done", { costedAt: day(3), syncSawIt: false });
    expect(await settleLiquidations(s.db, s.walletId)).toBe(1);
    expect(D((await s.realised())!).toString()).toBe("-200");
    expect(await s.departures()).toEqual([
      { kind: "chain", tokenQty: whole(4), shares: "4", occurredAt: s.liquidatedAt, realisedPnlUsd: null },
    ]);
  });

  it("takes the shares out itself for a liquidation from before the wallet was linked", async () => {
    const s = await seed("done", { linkedAt: day(7), costedAt: day(8), syncSawIt: false });
    await settleLiquidations(s.db, s.walletId);
    expect((await s.departures()).map((d) => d.tokenQty)).toEqual([whole(4)]);
  });

  it("writes no second departure for a wallet linked, liquidated, unlinked and linked again before its costing", async () => {
    // First linked on day 1, liquidated on day 5 (position-sync took them out), linked again on day 8, costed on day 9.
    const s = await seed("done", { firstLinkedAt: day(1), linkedAt: day(8), costedAt: day(9) });
    await settleLiquidations(s.db, s.walletId);
    expect((await s.departures()).map((d) => d.kind)).toEqual(["transfer_out"]);
  });

  it("takes the shares out itself near the costing when position-sync hadn't seen them go yet", async () => {
    // Liquidated on day 5, costed moments later on day 5: position-sync never wrote a departure for it.
    const costedAt = new Date(day(5).getTime() + 60_000);
    const s = await seed("done", { costedAt, syncSawIt: false });
    await settleLiquidations(s.db, s.walletId);
    expect((await s.departures()).map((d) => d.kind)).toEqual(["chain"]);
  });

  it("writes no second departure where position-sync saw them go just after the costing began", async () => {
    // Costed (begun) a minute before the liquidation, but position-sync still wrote its departure before the commit.
    const costedAt = new Date(day(5).getTime() - 2 * 60_000);
    const s = await seed("done", { costedAt });
    await settleLiquidations(s.db, s.walletId);
    expect((await s.departures()).map((d) => d.kind)).toEqual(["transfer_out"]);
  });

  it("writes no second departure where position-sync already took the shares out", async () => {
    const s = await seed("done");
    await settleLiquidations(s.db, s.walletId);
    expect((await s.departures()).map((d) => d.kind)).toEqual(["transfer_out"]);
  });

  it("settles a costed wallet linked again while its gap is read, by when it was costed, not the job's status", async () => {
    const s = await seed("queued", { costedAt: day(3), syncSawIt: false });
    expect(await settleLiquidations(s.db, s.walletId)).toBe(1);
    expect(await s.departures()).toHaveLength(1);
  });

  it("writes each liquidation's departure once", async () => {
    const s = await seed("done", { costedAt: day(3), syncSawIt: false });
    await Promise.all([settleLiquidations(s.db, s.walletId), settleLiquidations(s.db, s.walletId)]);
    await settleLiquidations(s.db, s.walletId);
    expect(await s.departures()).toHaveLength(1);
  });

  it("writes no departure for the Mercury wallet, whose every departure position-sync records", async () => {
    const s = await seed("done", { costedAt: day(3), syncSawIt: false });
    // The wallet as the account's own: the other is no longer primary, so the one-primary index allows it.
    const [me] = await s.db.select().from(wallets).where(eq(wallets.id, s.walletId));
    await s.db.update(wallets).set({ isPrimary: false }).where(eq(wallets.userId, me!.userId));
    await s.db
      .update(wallets)
      .set({ isPrimary: true, kind: "privy_embedded" })
      .where(eq(wallets.id, s.walletId));
    expect(await settleLiquidations(s.db, s.walletId)).toBe(1);
    expect(D((await s.realised())!).toString()).toBe("-200");
    expect(await s.departures()).toEqual([]);
  });

  it("writes nothing at all for a wallet unlinked before it was settled: frozen as it was", async () => {
    const s = await seed("done", { costedAt: day(3), syncSawIt: false });
    await s.db
      .update(wallets)
      .set({ unlinkedAt: day(20) })
      .where(eq(wallets.id, s.walletId));
    expect(await settleLiquidations(s.db, s.walletId)).toBe(0);
    expect(await s.realised()).toBeNull();
    expect(await s.departures()).toEqual([]);
  });

  it("writes each liquidation once", async () => {
    const s = await seed("done");
    await settleLiquidations(s.db, s.walletId);
    expect(await settleLiquidations(s.db, s.walletId)).toBe(0);
    expect(D((await s.realised())!).toString()).toBe("-200");
  });
});
