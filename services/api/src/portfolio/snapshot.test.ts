import { describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { D, ZERO } from "@mercury/core";
import type { ChainReader, TokenBalance } from "@mercury/chain";
import type { TokenPrice } from "@mercury/market";
import { testDb } from "../db/testing.js";
import { portfolioSnapshots, users, wallets } from "../db/schema.js";
import type { Db } from "../db/client.js";
import { snapshotAllPortfolios, type SnapshotDeps } from "./snapshot.js";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT = "Xsc9NVDAx";
const ADDRESS = (i: number) => `Wa11et${String(i).padStart(38, "0")}`;

const seed = async (count: number): Promise<{ db: Db; ids: string[]; walletIds: string[] }> => {
  const db = await testDb();
  const ids: string[] = [];
  const walletIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const [user] = await db
      .insert(users)
      .values({ privyUserId: `did:privy:u${i}` })
      .returning();
    ids.push(user!.id);
    const [wallet] = await db
      .insert(wallets)
      .values({ userId: user!.id, address: ADDRESS(i), kind: "privy_embedded", isPrimary: true })
      .returning();
    walletIds.push(wallet!.id);
  }
  return { db, ids, walletIds };
};

const price: TokenPrice = {
  mint: MINT,
  usdPricePerToken: D("100"),
  pricePerShare: D("100"),
  changePct24h: D("0"),
  liquidityUsd: D("1000000"),
  multiplier: D(1),
  observedAt: null,
};

/** One share of a $100 stock and $14.25 of cash, for every wallet. */
const deps = (over: Partial<SnapshotDeps> = {}): SnapshotDeps => ({
  walletHoldings: async () => [{ shares: D("1"), wrappers: [{ mint: MINT }] }],
  chain: {
    mintConfig: async () => null,
    tokenBalances: async (): Promise<TokenBalance[]> => [{ mint: USDC, rawAmount: 14_250_000n, decimals: 6 }],
  } as ChainReader,
  prices: { pricesFor: async () => new Map([[MINT, price]]) } as unknown as SnapshotDeps["prices"],
  usdcMint: USDC,
  debt: async () => ZERO,
  baskets: async () => ({ totalUsd: ZERO, baskets: [], fetchedAt: null }),
  ...over,
});

const rowsFor = (db: Db, userId: string) =>
  db
    .select()
    .from(portfolioSnapshots)
    .where(eq(portfolioSnapshots.userId, userId))
    .orderBy(asc(portfolioSnapshots.capturedAt));

describe("snapshotAllPortfolios", () => {
  it("writes one reading per account, stocks and cash apart and together", async () => {
    const { db, ids } = await seed(1);

    const summary = await snapshotAllPortfolios(db, deps(), new Date("2026-09-30T12:34:56.000Z"));

    expect(summary).toEqual({ wallets: 1, written: 1, failed: 0, missed: [] });
    const rows = await rowsFor(db, ids[0]!);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.stocksUsd)).toBe(100);
    expect(Number(rows[0]!.cashUsd)).toBe(14.25);
    expect(Number(rows[0]!.basketUsd)).toBe(0);
    expect(Number(rows[0]!.totalUsd)).toBe(114.25);
  });

  it("includes complete basket value and skips an incomplete basket read", async () => {
    const { db, ids } = await seed(1);
    const at = new Date("2026-09-30T12:05:00.000Z");
    await snapshotAllPortfolios(
      db,
      deps({
        baskets: async () => ({ totalUsd: D("50"), baskets: [], fetchedAt: at }),
      }),
      at,
    );
    const [saved] = await rowsFor(db, ids[0]!);
    expect(Number(saved!.totalUsd)).toBe(164.25);
    expect(Number(saved!.basketUsd)).toBe(50);

    const later = new Date("2026-09-30T13:05:00.000Z");
    const summary = await snapshotAllPortfolios(
      db,
      deps({
        baskets: async () => {
          throw new Error("partial positions");
        },
      }),
      later,
    );
    expect(summary.written).toBe(0);
    expect(await rowsFor(db, ids[0]!)).toHaveLength(1);
  });

  it("keys the reading to the top of the hour, not to the moment it ran", async () => {
    const { db, ids } = await seed(1);
    await snapshotAllPortfolios(db, deps(), new Date("2026-09-30T12:34:56.000Z"));
    const rows = await rowsFor(db, ids[0]!);
    expect(rows[0]!.capturedAt.toISOString()).toBe("2026-09-30T12:00:00.000Z");
  });

  it("upserts within the hour, so a restart corrects the reading instead of doubling it", async () => {
    const { db, ids } = await seed(1);
    await snapshotAllPortfolios(db, deps(), new Date("2026-09-30T12:05:00.000Z"));
    await snapshotAllPortfolios(
      db,
      deps({ walletHoldings: async () => [{ shares: D("3"), wrappers: [{ mint: MINT }] }] }),
      new Date("2026-09-30T12:55:00.000Z"),
    );

    const rows = await rowsFor(db, ids[0]!);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.stocksUsd)).toBe(300);
  });

  it("adds a row once the hour turns over", async () => {
    const { db, ids } = await seed(1);
    await snapshotAllPortfolios(db, deps(), new Date("2026-09-30T12:05:00.000Z"));
    await snapshotAllPortfolios(db, deps(), new Date("2026-09-30T13:05:00.000Z"));
    expect(await rowsFor(db, ids[0]!)).toHaveLength(2);
  });

  it("records an empty account as zero rather than skipping it, so its line starts at zero", async () => {
    const { db, ids } = await seed(1);
    const empty = deps({
      walletHoldings: async () => [],
      chain: { mintConfig: async () => null, tokenBalances: async () => [] } as ChainReader,
    });

    await snapshotAllPortfolios(db, empty, new Date("2026-09-30T12:00:00.000Z"));

    const rows = await rowsFor(db, ids[0]!);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.totalUsd)).toBe(0);
  });

  it("lets one unreadable wallet fail without costing the others their reading", async () => {
    const { db, ids, walletIds } = await seed(3);
    const flaky = deps({
      chain: {
        mintConfig: async () => null,
        tokenBalances: async (owner: string) => {
          if (owner === ADDRESS(1)) throw new Error("node said no");
          return [{ mint: USDC, rawAmount: 14_250_000n, decimals: 6 }];
        },
      } as ChainReader,
    });

    const summary = await snapshotAllPortfolios(db, flaky, new Date("2026-09-30T12:00:00.000Z"));

    expect(summary).toEqual({ wallets: 3, written: 2, failed: 1, missed: [walletIds[1]] });
    expect(await rowsFor(db, ids[0]!)).toHaveLength(1);
    expect(await rowsFor(db, ids[1]!)).toHaveLength(0);
    expect(await rowsFor(db, ids[2]!)).toHaveLength(1);
  });

  it("does nothing, without complaint, when there are no accounts", async () => {
    const db = await testDb();
    expect(await snapshotAllPortfolios(db, deps(), new Date())).toEqual({
      wallets: 0,
      written: 0,
      failed: 0,
      missed: [],
    });
  });

  it("asks the price board only for the mints the account actually holds", async () => {
    const { db } = await seed(1);
    const asked: string[][] = [];
    await snapshotAllPortfolios(
      db,
      deps({
        prices: {
          pricesFor: async (mints: readonly string[]) => {
            asked.push([...mints]);
            return new Map([[MINT, price]]);
          },
        } as unknown as SnapshotDeps["prices"],
      }),
      new Date("2026-09-30T12:00:00.000Z"),
    );
    expect(asked).toEqual([[MINT]]);
  });
});

describe("snapshotAllPortfolios, against a loan", () => {
  const at = new Date("2026-09-30T12:00:00.000Z");

  it("records net worth and the debt behind it", async () => {
    const { db, ids } = await seed(1);
    await snapshotAllPortfolios(db, deps({ debt: async () => D("300") }), at);

    const [row] = await rowsFor(db, ids[0]!);
    // One share at $100 plus $14.25 of cash, less $300 owed.
    expect(Number(row!.stocksUsd)).toBeCloseTo(100, 2);
    expect(Number(row!.cashUsd)).toBeCloseTo(14.25, 2);
    expect(Number(row!.debtUsd)).toBeCloseTo(300, 2);
    expect(Number(row!.totalUsd)).toBeCloseTo(-185.75, 2);
  });

  /*
   * A hole in the chart is visibly missing. A gross total sitting in a net
   * column is not, and it would outlive the outage that wrote it.
   */
  it("skips the reading rather than recording a gross one when the loan cannot be read", async () => {
    const { db, ids } = await seed(1);
    const summary = await snapshotAllPortfolios(db, deps({ debt: async () => null }), at);

    expect(summary.written).toBe(0);
    expect(summary.failed).toBe(1);
    expect(await rowsFor(db, ids[0]!)).toHaveLength(0);
  });

  it("leaves an account with no loan exactly where it was", async () => {
    const { db, ids } = await seed(1);
    await snapshotAllPortfolios(db, deps(), at);
    const [row] = await rowsFor(db, ids[0]!);
    expect(Number(row!.debtUsd)).toBe(0);
    expect(Number(row!.totalUsd)).toBeCloseTo(114.25, 2);
  });
});

describe("snapshotAllPortfolios, for the accounts it missed", () => {
  const at = new Date("2026-09-30T12:34:56.000Z");

  /* A reading missed is a gap in the chart forever, so it is worth saying whose. */
  it("says which accounts it could not read", async () => {
    const { db, ids, walletIds } = await seed(3);
    const summary = await snapshotAllPortfolios(
      db,
      deps({
        walletHoldings: async (userId) => {
          if (userId === ids[1]) throw new Error("solana getTokenAccountsByOwner returned 429");
          return [{ shares: D("1"), wrappers: [{ mint: MINT }] }];
        },
      }),
      at,
    );
    expect(summary).toMatchObject({ written: 2, failed: 1, missed: [walletIds[1]] });
  });

  it("reads only the accounts it is given", async () => {
    const { db, ids, walletIds } = await seed(3);
    const summary = await snapshotAllPortfolios(db, deps(), at, { only: new Set([walletIds[2]!]) });
    expect(summary).toMatchObject({ wallets: 1, written: 1, missed: [] });
    expect(await rowsFor(db, ids[0]!)).toHaveLength(0);
    expect(await rowsFor(db, ids[2]!)).toHaveLength(1);
  });
});

describe("snapshotAllPortfolios, linked wallets", () => {
  const at = new Date("2026-11-21T10:20:00.000Z");

  it("takes a reading of each followed wallet on its own, and none of an unlinked one", async () => {
    const { db, ids, walletIds } = await seed(1);
    const [linked] = await db
      .insert(wallets)
      .values({ userId: ids[0]!, address: "Phantom1", kind: "external", isPrimary: false })
      .returning();
    await db
      .insert(wallets)
      .values({ userId: ids[0]!, address: "Gone", kind: "external", isPrimary: false, unlinkedAt: at });
    const asked: string[] = [];

    const summary = await snapshotAllPortfolios(
      db,
      deps({
        walletHoldings: async (_userId, walletId) => {
          asked.push(walletId);
          return [{ shares: D(walletId === linked!.id ? "3" : "1"), wrappers: [{ mint: MINT }] }];
        },
      }),
      at,
    );

    expect(summary).toMatchObject({ wallets: 2, written: 2, failed: 0 });
    expect([...asked].sort()).toEqual([walletIds[0]!, linked!.id].sort());
    const rows = await db.select().from(portfolioSnapshots).where(eq(portfolioSnapshots.userId, ids[0]!));
    const byWallet = new Map(rows.map((r) => [r.walletId, r.stocksUsd]));
    expect(byWallet.get(walletIds[0]!)).toBe("100.000000000000000000");
    expect(byWallet.get(linked!.id)).toBe("300.000000000000000000");
  });

  it("writes no reading for a wallet unlinked while its reading was being taken", async () => {
    const { db, ids } = await seed(1);
    const [linked] = await db
      .insert(wallets)
      .values({ userId: ids[0]!, address: "Phantom1", kind: "external", isPrimary: false })
      .returning();

    const summary = await snapshotAllPortfolios(
      db,
      deps({
        walletHoldings: async (_userId, walletId) => {
          if (walletId === linked!.id)
            await db.update(wallets).set({ unlinkedAt: at }).where(eq(wallets.id, walletId));
          return [{ shares: D("1"), wrappers: [{ mint: MINT }] }];
        },
      }),
      at,
    );

    expect(summary).toMatchObject({ wallets: 2, written: 1, failed: 0 });
    const rows = await db
      .select()
      .from(portfolioSnapshots)
      .where(eq(portfolioSnapshots.walletId, linked!.id));
    expect(rows).toEqual([]);
  });
});
