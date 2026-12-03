import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { ChainHistory, TransactionDetail } from "@mercury/chain";
import { D } from "@mercury/core";
import type { PastPriceSource, PriceBoard } from "@mercury/market";
import { mercuryWallet, testDb } from "../db/testing.js";
import {
  activities,
  historyEvents,
  historyJobs,
  loanEvents,
  historyTxs,
  instruments,
  lots,
  tokens,
  users,
  wallets,
} from "../db/schema.js";
import { DORMANT_IDLE_MS, RECENT_IDLE_MS } from "../jobs/tiers.js";
import type { Log } from "../log/index.js";
import { RateLimited, REFUSAL_PAUSE_MS } from "./budget.js";
import { queueHistory } from "./queue.js";
import {
  OWN_WAIT_GIVE_UP_AFTER,
  PAST_GIVE_UP_AFTER,
  costPass,
  historyPass,
  listedMints,
  nextPassIn,
} from "./runner.js";
import type { KaminoLoans } from "../lending/kamino-loans.js";
import type { LendingPosition } from "../lending/ports.js";

const ME = "Phantom1111111111111111111111111111111111111";
const TSLAX = "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB";
const ACCT = "TslaAcct11111111111111111111111111111111111";
const T0 = Date.parse("2026-11-24T12:00:00.000Z");

const bought: TransactionDetail = {
  signature: "S1",
  blockTime: 1_760_000_000,
  succeeded: true,
  accountKeys: [ME],
  feeLamports: 5_000n,
  preLamports: [1n],
  postLamports: [1n],
  preTokens: [],
  postTokens: [{ owner: ME, mint: TSLAX, rawAmount: 10n, decimals: 8 }],
};

const chain = (over: Partial<ChainHistory> = {}): ChainHistory => ({
  tokenAccountsFor: async () => [],
  ownedTokenAccounts: async () => [
    {
      address: ACCT,
      mint: TSLAX,
      programId: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
      rawAmount: 10n,
      decimals: 8,
    },
  ],
  signatures: async (_a, page) =>
    page.until === "S1" ? [] : [{ signature: "S1", slot: 1, blockTime: bought.blockTime, failed: false }],
  transaction: async () => bought,
  ...over,
});

const warned: unknown[] = [];
const log = { warn: (o: unknown) => void warned.push(o) } as unknown as Log;

const seed = async (lastViewedAt: Date | null = null) => {
  const db = await testDb();
  const [user] = await db.insert(users).values({ privyUserId: "did:privy:runner" }).returning();
  await mercuryWallet(db, user!.id);
  const [w] = await db
    .insert(wallets)
    .values({
      userId: user!.id,
      address: ME,
      kind: "external",
      isPrimary: false,
      linkedAt: new Date(T0),
      lastViewedAt,
    })
    .returning();
  const job = async () => (await db.select().from(historyJobs).where(eq(historyJobs.walletId, w!.id)))[0]!;
  return { db, userId: user!.id, walletId: w!.id, job };
};

const run = (db: Awaited<ReturnType<typeof seed>>["db"], history: ChainHistory, laneBusy = () => false) =>
  historyPass({
    db,
    reader: { history, listedMints: async () => new Set([TSLAX]), laneBusy },
    now: () => T0,
    log,
  });

describe("historyPass", () => {
  it("does nothing, and says nothing, with nothing due", async () => {
    const s = await seed();
    expect(await run(s.db, chain())()).toBeNull();
  });

  it("reads a wallet's first read through to read, and its next pass is due by when it was last viewed", async () => {
    const s = await seed(new Date(T0 - 60_000));
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });

    expect(await run(s.db, chain())()).toBe("first read: 1 transactions, 1 events across 1 accounts");
    expect(await s.job()).toMatchObject({
      status: "read",
      cursors: { [ACCT]: "S1" },
      runAfter: new Date(T0 + RECENT_IDLE_MS),
    });
  });

  it("says nothing for a later pass that found nothing new", async () => {
    const s = await seed();
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });
    await s.db
      .update(historyJobs)
      .set({ status: "read", cursors: { [ACCT]: "S1" } })
      .where(eq(historyJobs.walletId, s.walletId));
    expect(await run(s.db, chain())()).toBeNull();
    expect((await s.job()).runAfter).toEqual(new Date(T0 + DORMANT_IDLE_MS));
  });

  it("claims nothing while the jobs' own lane is refused", async () => {
    const s = await seed();
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });
    expect(await run(s.db, chain(), () => true)()).toBeNull();
    expect(await s.job()).toMatchObject({ status: "queued", runAfter: new Date(T0) });
  });

  it("puts the job back for a minute when the node refuses the reader, with no mark against the wallet", async () => {
    const s = await seed();
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });
    const refusing = chain({
      ownedTokenAccounts: async () => {
        throw new RateLimited();
      },
    });
    expect(await run(s.db, refusing)()).toBe("paused: the node refused the reader");
    expect(await s.job()).toMatchObject({
      status: "queued",
      attempts: 0,
      runAfter: new Date(T0 + REFUSAL_PAUSE_MS),
    });
  });

  it("puts the job back for a minute when Kamino can't say what is pledged, with no mark against the wallet", async () => {
    const s = await seed();
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });
    const pass = historyPass({
      db: s.db,
      reader: {
        history: chain(),
        listedMints: async () => new Set([TSLAX]),
        laneBusy: () => false,
        pledged: async () => {
          throw new Error("kamino 503");
        },
      },
      now: () => T0,
      log,
    });
    expect(await pass()).toBe("paused: Kamino could not be read");
    expect(await s.job()).toMatchObject({
      status: "queued",
      attempts: 0,
      runAfter: new Date(T0 + REFUSAL_PAUSE_MS),
    });
  });

  it("counts any other failure against the job, tries later, and still reports it", async () => {
    const s = await seed();
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });
    const broken = chain({
      transaction: async () => {
        throw new Error("solana getTransaction returned 500");
      },
    });
    await expect(run(s.db, broken)()).rejects.toThrow("returned 500");
    expect(await s.job()).toMatchObject({ status: "queued", attempts: 1, runAfter: new Date(T0 + 60_000) });
    expect((await s.job()).lastError).toContain("returned 500");
  });
});

describe("historyPass, the Mercury wallet's Earn shares", () => {
  const SHARES = "SteakShares1111111111111111111111111111111";
  const SHARES_ACCT = "SharesAcct111111111111111111111111111111111";
  const sharesIn: TransactionDetail = {
    ...bought,
    signature: "X1",
    postTokens: [{ owner: "MercuryMain", mint: SHARES, rawAmount: 1_000_000n, decimals: 6 }],
  };

  it("gives the Mercury wallet a job, and reads only its Earn share accounts: never its stocks", async () => {
    const db = await testDb();
    const [user] = await db.insert(users).values({ privyUserId: "did:privy:main" }).returning();
    const mainId = await mercuryWallet(db, user!.id, "MercuryMain");
    const asked: string[] = [];
    const history = chain({
      ownedTokenAccounts: async () => [
        { address: ACCT, mint: TSLAX, programId: "Tokenz", rawAmount: 10n, decimals: 8 },
        { address: SHARES_ACCT, mint: SHARES, programId: "Tokenkeg", rawAmount: 1_000_000n, decimals: 6 },
      ],
      signatures: async (address, page) =>
        page.until !== undefined
          ? []
          : address === SHARES_ACCT
            ? [{ signature: "X1", slot: 1, blockTime: bought.blockTime, failed: false }]
            : [{ signature: "S1", slot: 1, blockTime: bought.blockTime, failed: false }],
      transaction: async (sig) => {
        asked.push(sig);
        return sig === "X1" ? sharesIn : bought;
      },
    });
    const pass = historyPass({
      db,
      reader: {
        history,
        listedMints: async () => new Set([TSLAX, SHARES]),
        laneBusy: () => false,
        earnShareMints: async () => new Set([SHARES]),
        // Earn shares are never pledged: Kamino is not asked, and its being down holds nothing up.
        pledged: async () => {
          throw new Error("kamino down");
        },
      },
      // Loan-watch reads every loan's history: this job doesn't.
      loan: {
        lending: {
          position: async () => {
            throw new Error("asked for the loan");
          },
        },
        loans: { transactions: async () => [], days: async () => [] },
        market: "Market",
        usdcMint: "USDC",
      },
      now: () => T0,
      log,
    });

    warned.length = 0;
    expect(await pass()).toBe("first read: 1 transactions, 1 events across 1 accounts");
    expect(asked).toEqual(["X1"]);
    expect(warned).toEqual([]);
    const [job] = await db.select().from(historyJobs).where(eq(historyJobs.walletId, mainId));
    expect([job!.status, job!.cursors]).toEqual(["read", { [SHARES_ACCT]: "X1" }]);
    // A pass a day: shares are rarely sent to it by hand.
    expect(job!.runAfter).toEqual(new Date(T0 + 24 * 60 * 60_000));
    const events = await db.select().from(historyEvents);
    expect(events.map((e) => e.mint)).toEqual([SHARES]);
  });
});

describe("historyPass, with the wallet's loan", () => {
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const borrowed = {
    signature: "L1",
    at: new Date(T0 - 86_400_000),
    action: "borrow" as const,
    mint: USDC,
    symbol: "USDC",
    amount: D(200),
    priceUsd: D(1),
    valueUsd: D(200),
    liquidation: false,
  };
  const loans = (txs: KaminoLoans["transactions"]): KaminoLoans => ({
    transactions: txs,
    days: async () => [],
  });
  const withLoan = (
    db: Awaited<ReturnType<typeof seed>>["db"],
    position: () => Promise<LendingPosition | null>,
    kamino: KaminoLoans,
  ) =>
    historyPass({
      db,
      reader: { history: chain(), listedMints: async () => new Set([TSLAX]), laneBusy: () => false },
      loan: { lending: { position }, loans: kamino, market: "Market", usdcMint: USDC },
      now: () => T0,
      log,
    });

  it("reads the loan's history after the tokens, and says how much it found", async () => {
    const s = await seed();
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });
    const pass = withLoan(
      s.db,
      async () => ({ obligation: "Obligation" }) as LendingPosition,
      loans(async () => [borrowed]),
    );
    expect(await pass()).toBe("first read: 1 transactions, 1 events across 1 accounts, 1 loan events");
    const [row] = await s.db.select().from(loanEvents).where(eq(loanEvents.walletId, s.walletId));
    expect([row!.kind, row!.originSource]).toEqual(["borrow", "chain"]);
  });

  it("books a liquidation it finds as a sale, against what the shares had cost", async () => {
    const s = await seed();
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });
    // Costed, as a costing leaves it: done, and when.
    await s.db
      .update(historyJobs)
      .set({ status: "done", costedAt: new Date(T0) })
      .where(eq(historyJobs.walletId, s.walletId));
    const [i] = await s.db.insert(instruments).values({ ticker: "TSLA", name: "Tesla" }).returning();
    const [t] = await s.db
      .insert(tokens)
      .values({ instrumentId: i!.id, mint: TSLAX, symbol: "TSLAx", issuer: "backed", decimals: 8 })
      .returning();
    // 2 TSLAx at $200, from the wallet's costed past.
    await s.db.insert(lots).values({
      userId: s.userId,
      walletId: s.walletId,
      tokenId: t!.id,
      instrumentId: i!.id,
      tokenQty: 200_000_000n,
      shares: "2",
      unitCostUsd: "200",
      feeUsd: "0",
      acquiredAt: new Date(T0 - 10 * 86_400_000),
      source: "chain",
    });
    const pass = withLoan(
      s.db,
      async () => ({ obligation: "Obligation" }) as LendingPosition,
      loans(async () => [
        borrowed,
        {
          signature: "Liq",
          at: new Date(T0 - 3_600_000),
          action: "liquidate" as const,
          mint: TSLAX,
          symbol: "TSLAx",
          amount: D(1),
          priceUsd: D(150),
          valueUsd: D(150),
          liquidation: true,
        },
      ]),
    );
    await pass();
    const [row] = await s.db.select().from(loanEvents).where(eq(loanEvents.txSignature, "Liq"));
    // Sold 1 for $150 that had cost $200.
    expect([row!.kind, D(row!.realisedPnlUsd!).toString()]).toEqual(["liquidation", "-50"]);
  });

  it("finishes the tokens' pass when the loan can't be read, and says why in the log", async () => {
    const s = await seed();
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });
    warned.length = 0;
    const pass = withLoan(
      s.db,
      async () => {
        throw new Error("rpc down");
      },
      loans(async () => [borrowed]),
    );
    expect(await pass()).toBe("first read: 1 transactions, 1 events across 1 accounts");
    expect((await s.job()).status).toBe("read");
    expect(warned).toHaveLength(1);
  });
});

describe("nextPassIn", () => {
  it("is five minutes for a wallet viewed this week, and an hour otherwise", () => {
    expect(nextPassIn(new Date(T0 - 24 * 60 * 60_000), T0)).toBe(RECENT_IDLE_MS);
    expect(nextPassIn(new Date(T0 - 8 * 24 * 60 * 60_000), T0)).toBe(DORMANT_IDLE_MS);
    expect(nextPassIn(null, T0)).toBe(DORMANT_IDLE_MS);
  });
});

describe("listedMints", () => {
  it("is the stocks' tokens, USDC and the Earn share tokens", async () => {
    const db = await testDb();
    const [i] = await db.insert(instruments).values({ ticker: "TSLA", name: "Tesla" }).returning();
    await db
      .insert(tokens)
      .values({ instrumentId: i!.id, mint: TSLAX, symbol: "TSLAx", issuer: "backed", decimals: 8 });
    const mints = await listedMints({ db, usdcMint: "USDC", earnShareMints: async () => ["Shares"] })();
    expect([...mints].sort()).toEqual(["Shares", TSLAX, "USDC"].sort());
  });

  it("still reads the stocks and USDC when Earn's list cannot be read", async () => {
    const db = await testDb();
    const mints = await listedMints({
      db,
      usdcMint: "USDC",
      earnShareMints: async () => {
        throw new Error("kamino api down");
      },
    })();
    expect([...mints]).toEqual(["USDC"]);
  });
});

const costBoard: PriceBoard = {
  pricesFor: async (mints) =>
    new Map(
      mints.map((mint) => [
        mint,
        {
          mint,
          usdPricePerToken: D(77),
          pricePerShare: D(77),
          changePct24h: null,
          liquidityUsd: D(0),
          multiplier: D(1),
          observedAt: null,
        },
      ]),
    ),
};

describe("costPass", () => {
  const seedRead = async () => {
    const s = await seed();
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });
    await s.db.update(historyJobs).set({ status: "read" }).where(eq(historyJobs.walletId, s.walletId));
    // One transfer in, priced from the past: nothing exact to fall back on.
    await s.db.insert(historyTxs).values({ signature: "S1", slot: 1n, blockTime: new Date(T0), raw: {} });
    await s.db.insert(historyEvents).values({
      walletId: s.walletId,
      account: ACCT,
      signature: "S1",
      blockTime: new Date(T0),
      kind: "in",
      mint: TSLAX,
      amountRaw: 100_000_000n,
      sourceOwner: "Exchange111",
    });
    const [i] = await s.db.insert(instruments).values({ ticker: "TSLA", name: "Tesla" }).returning();
    await s.db
      .insert(tokens)
      .values({ instrumentId: i!.id, mint: TSLAX, symbol: "TSLAx", issuer: "backed", decimals: 8 });
    return s;
  };
  const board: PriceBoard = {
    pricesFor: async (mints) =>
      new Map(
        mints.map((mint) => [
          mint,
          {
            mint,
            usdPricePerToken: D(77),
            pricePerShare: D(77),
            changePct24h: null,
            liquidityUsd: D(0),
            multiplier: D(1),
            observedAt: null,
          },
        ]),
      ),
  };

  it("costs a read wallet and says so, then is quiet", async () => {
    const s = await seedRead();
    let clock = T0;
    const pass = costPass({ db: s.db, past: { priceAt: async () => D(250) }, board, now: () => clock, log });
    expect(await pass()).toBe("first costing: 1 lots, 0 dividends from 1 movements");
    expect((await s.job()).status).toBe("done");
    clock += 1_000;
    expect(await pass()).toBeNull();
  });

  it("books a liquidation read before the wallet's costs once they are known", async () => {
    const s = await seedRead();
    // Kamino sold half a share for $100, an hour after the transfer in priced at $250.
    const [liq] = await s.db
      .insert(loanEvents)
      .values({
        userId: s.userId,
        walletId: s.walletId,
        kind: "liquidation",
        usdAmount: "100",
        ticker: "TSLA",
        tokensRaw: "50000000",
        debtAfterUsd: "0",
        collateralAfterUsd: "0",
        originSource: "chain",
        txSignature: "Liq",
        occurredAt: new Date(T0 + 3_600_000),
      })
      .returning();
    await s.db.insert(activities).values({
      userId: s.userId,
      walletId: s.walletId,
      kind: "liquidation",
      title: "Sold by Kamino",
      amountUsd: "100",
      refTable: "loan_event",
      refId: liq!.id,
      txSignature: "Liq",
      mint: TSLAX,
    });
    const pass = costPass({ db: s.db, past: { priceAt: async () => D(250) }, board, now: () => T0, log });
    await pass();
    const [row] = await s.db.select().from(loanEvents).where(eq(loanEvents.id, liq!.id));
    expect(D(row!.realisedPnlUsd!).toString()).toBe("-25");
  });

  it("rests a failing wallet, and after repeated failures costs it from Mercury's own prices", async () => {
    const s = await seedRead();
    let clock = T0;
    let asked = 0;
    const past: PastPriceSource = {
      priceAt: async () => {
        asked += 1;
        throw new Error("yahoo chart returned 503");
      },
    };
    const pass = costPass({ db: s.db, past, board, now: () => clock, log });

    for (let i = 0; i < PAST_GIVE_UP_AFTER; i++) {
      await expect(pass()).rejects.toThrow("503");
      // Resting: the next pass passes it by until its rest is over.
      expect(await pass()).toBeNull();
      clock += 60 * 60_000;
    }
    expect((await s.job()).status).toBe("read");

    expect(await pass()).toBe("first costing: 1 lots, 0 dividends from 1 movements");
    expect(asked).toBe(PAST_GIVE_UP_AFTER);
    const [lot] = await s.db.select().from(lots).where(eq(lots.walletId, s.walletId));
    expect(lot).toMatchObject({ estimateSource: "link_day_price" });
    expect(D(lot!.unitCostUsd).toString()).toBe("77");
  });
});

describe("costPass, shares from another of the person's wallets", () => {
  it("waits for that wallet's costing, never gives up on the past price for it, and stops waiting after a while", async () => {
    const s = await seed();
    const OTHER = "Other1111111111111111111111111111111111111";
    const [other] = await s.db
      .insert(wallets)
      .values({
        userId: s.userId,
        address: OTHER,
        kind: "external",
        isPrimary: false,
        linkedAt: new Date(T0),
      })
      .returning();
    await queueHistory(s.db, { walletId: other!.id, userId: s.userId, now: new Date(T0) });
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0) });
    await s.db.update(historyJobs).set({ status: "read" }).where(eq(historyJobs.walletId, s.walletId));
    await s.db.insert(historyTxs).values({ signature: "S1", slot: 1n, blockTime: new Date(T0), raw: {} });
    await s.db.insert(historyEvents).values({
      walletId: s.walletId,
      account: ACCT,
      signature: "S1",
      blockTime: new Date(T0),
      kind: "in",
      mint: TSLAX,
      amountRaw: 100_000_000n,
      sourceOwner: OTHER,
    });
    const [i] = await s.db.insert(instruments).values({ ticker: "TSLA", name: "Tesla" }).returning();
    await s.db
      .insert(tokens)
      .values({ instrumentId: i!.id, mint: TSLAX, symbol: "TSLAx", issuer: "backed", decimals: 8 });

    let clock = T0;
    const pass = costPass({
      db: s.db,
      past: { priceAt: async () => D(250) },
      board: costBoard,
      now: () => clock,
      log,
    });
    for (let n = 1; n <= OWN_WAIT_GIVE_UP_AFTER; n++) {
      expect(await pass()).toMatch(/^waiting for another of the person's wallets/);
      // Resting until its wait is over.
      expect(await pass()).toBeNull();
      clock += 60 * 60_000;
    }
    expect((await s.job()).status).toBe("read");
    // Waited long enough: priced from outside, at the past price, which waiting never gave up on.
    expect(await pass()).toBe("first costing: 1 lots, 0 dividends from 1 movements");
    const [lot] = await s.db.select().from(lots).where(eq(lots.walletId, s.walletId));
    expect(lot).toMatchObject({ estimateSource: "market_price" });
    expect(D(lot!.unitCostUsd).toString()).toBe("250");
  });
});

describe("historyPass, taking turns", () => {
  it("gives the reader to a waiting wallet once its turn is up, and goes back in line with its place kept", async () => {
    const s = await seed();
    const [other] = await s.db
      .insert(wallets)
      .values({
        userId: s.userId,
        address: "Other1111111111111111111111111111111111111",
        kind: "external",
        isPrimary: false,
        linkedAt: new Date(T0),
      })
      .returning();
    await queueHistory(s.db, { walletId: s.walletId, userId: s.userId, now: new Date(T0 - 2_000) });
    await queueHistory(s.db, { walletId: other!.id, userId: s.userId, now: new Date(T0 - 1_000) });
    // Two transactions: bought 10 (S1), then 2 more (S2).
    const later: TransactionDetail = {
      ...bought,
      signature: "S2",
      blockTime: bought.blockTime! + 1,
      preTokens: [{ owner: ME, mint: TSLAX, rawAmount: 10n, decimals: 8 }],
      postTokens: [{ owner: ME, mint: TSLAX, rawAmount: 12n, decimals: 8 }],
    };
    const history = chain({
      signatures: async () => [
        { signature: "S2", slot: 2, blockTime: later.blockTime, failed: false },
        { signature: "S1", slot: 1, blockTime: bought.blockTime, failed: false },
      ],
      transaction: async (sig) => (sig === "S2" ? later : bought),
    });
    const pass = historyPass({
      db: s.db,
      reader: { history, listedMints: async () => new Set([TSLAX]), laneBusy: () => false },
      now: () => T0,
      log,
      turnMs: 0,
    });

    expect(await pass()).toBe("took its turn: carrying on after the next wallet");
    const job = await s.job();
    expect(job.status).toBe("queued");
    expect(job.walks[ACCT]).toMatchObject({ newest: "S2", before: "S2" });
    expect(job.runAfter).toEqual(new Date(T0));
  });
});
