import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { ChainHistory, SignatureRef, TransactionDetail } from "@mercury/chain";
import { USDC_MINT } from "@mercury/chain";
import { testDb } from "../db/testing.js";
import { activities, notifications, users, walletStreams, wallets } from "../db/schema.js";
import { syncAllWalletEvents } from "./sync.js";

const KAMINO = "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD";

const WALLET = "6Yg9nNQEqCQBMcYHLrrfj6qGjcR6hvhdhHQZPjtDqLRT";
const USDC_ACCOUNT = "EDG4dRdPj7jsM9eCMHt5nRoFoXshXhWk7wUYcE5ibt2C";
const SIG = "5f121XsT7YRkYk5SoDMSMAtCmKKwm58NhWumjUNCtR4o6qPBgwCT2upBB3uUizLsykU51RSvLt1Z8Cwt5RXFcbAW";

const seed = async () => {
  const db = await testDb();
  const [user] = await db.insert(users).values({ privyUserId: "did:privy:test" }).returning();
  await db.insert(wallets).values({ userId: user!.id, address: WALLET, kind: "privy_embedded" });
  return { db, userId: user!.id };
};

const deposit: TransactionDetail = {
  signature: SIG,
  blockTime: 1_790_573_221,
  succeeded: true,
  accountKeys: ["FMVHP1xw6ZHB9zLGyrJeeAvEzCBgouH8bPzdkYqq2C5W", USDC_ACCOUNT],
  feeLamports: 5_000n,
  preLamports: [1_000_000_000n, 2_039_280n],
  postLamports: [999_995_000n, 2_039_280n],
  preTokens: [],
  postTokens: [{ mint: USDC_MINT, owner: WALLET, rawAmount: 500_000_000n, decimals: 6 }],
};

const ref: SignatureRef = { signature: SIG, slot: 451_224_633, blockTime: 1_790_573_221, failed: false };

/** A node that knows one USDC account and one deposit, on the account's stream. */
const node = (signaturesByAddress: Record<string, readonly SignatureRef[]>): ChainHistory => ({
  tokenAccountsFor: () => Promise.resolve([USDC_ACCOUNT]),
  signatures: (address, page) => {
    const all = signaturesByAddress[address] ?? [];
    // `until` is only ever the cursor; once set, this fake has nothing newer.
    return Promise.resolve(page.until === undefined ? all.slice(0, page.limit) : []);
  },
  transaction: (signature) => Promise.resolve(signature === SIG ? deposit : null),
});

describe("syncAllWalletEvents", () => {
  describe("the inbox", () => {
    /** Both streams behind the deposit, as in "writes a deposit once". */
    const behind = async () => {
      const { db, userId } = await seed();
      const [wallet] = await db.select().from(wallets).where(eq(wallets.address, WALLET));
      await db.insert(walletStreams).values([
        { walletId: wallet!.id, address: WALLET, cursor: "older" },
        { walletId: wallet!.id, address: USDC_ACCOUNT, cursor: "older" },
      ]);
      const history: ChainHistory = {
        tokenAccountsFor: () => Promise.resolve([USDC_ACCOUNT]),
        signatures: (address) => Promise.resolve(address === USDC_ACCOUNT ? [ref] : []),
        transaction: () => Promise.resolve(deposit),
      };
      return { db, userId, history };
    };
    const landed = new Date(1_790_573_221 * 1000);
    const after = (ms: number) => () => new Date(landed.getTime() + ms);

    it("tells the owner about money that just arrived, once", async () => {
      const { db, userId, history } = await behind();
      await syncAllWalletEvents(db, { history, lendingProgram: KAMINO, now: after(60_000) });

      const told = await db.select().from(notifications).where(eq(notifications.userId, userId));
      const [row] = await db.select().from(activities).where(eq(activities.userId, userId));
      expect(told).toHaveLength(1);
      expect(told[0]!.kind).toBe("money_in");
      expect(told[0]!.activityId).toBe(row!.id);

      await db.update(walletStreams).set({ cursor: "older" });
      await syncAllWalletEvents(db, { history, lendingProgram: KAMINO, now: after(90_000) });
      expect(await db.select().from(notifications)).toHaveLength(1);
    });

    /* A backfilled stream brings old history, and old history is not news. */
    it("records but does not tell about money that arrived more than a day ago", async () => {
      const { db, history } = await behind();
      await syncAllWalletEvents(db, { history, lendingProgram: KAMINO, now: after(25 * 60 * 60_000) });

      expect(await db.select().from(activities)).toHaveLength(1);
      expect(await db.select().from(notifications)).toHaveLength(0);
    });
  });
  it("records where each stream is on first sight, and writes nothing", async () => {
    const { db } = await seed();
    const summary = await syncAllWalletEvents(db, {
      lendingProgram: KAMINO,
      history: node({ [WALLET]: [ref], [USDC_ACCOUNT]: [ref] }),
    });

    expect(summary).toEqual({ wallets: 1, checked: 1, failed: 0, written: 0 });
    const rows = await db.select().from(activities);
    expect(rows).toEqual([]);

    const streams = await db.select().from(walletStreams);
    expect(streams.map((s) => s.address).sort()).toEqual([USDC_ACCOUNT, WALLET].sort());
    expect(streams.every((s) => s.cursor === SIG)).toBe(true);
  });

  it("backfills the very first deposit into a fresh wallet, even though the wallet's own stream has no prior history to baseline against", async () => {
    // The regression this guards: a Privy wallet is created off-chain, so its
    // own address can have zero signature history for any number of passes.
    // The pass where the first deposit lands is often also the first pass
    // that ever touches the wallet's own stream — so if "was this wallet
    // already known" were read from the wallet's own cursor rather than from
    // whether its stream row already existed, that cursor would still be
    // null on exactly this pass, and the newly discovered USDC stream would
    // baseline right along with it, losing the deposit that funded it.
    const { db, userId } = await seed();

    let ataExists = false;
    const history: ChainHistory = {
      tokenAccountsFor: () => Promise.resolve(ataExists ? [USDC_ACCOUNT] : []),
      signatures: (addr) => {
        if (!ataExists) return Promise.resolve([]);
        return Promise.resolve(addr === WALLET || addr === USDC_ACCOUNT ? [ref] : []);
      },
      transaction: (signature) => Promise.resolve(signature === SIG ? deposit : null),
    };

    // Pass one: nothing on chain yet. The wallet's own stream is created and
    // baselines on empty history, same as any brand-new wallet — its cursor
    // stays null because there is nothing yet to advance it past.
    const first = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(first.written).toBe(0);
    const ownAfterFirst = await db.select().from(walletStreams).where(eq(walletStreams.address, WALLET));
    expect(ownAfterFirst[0]!.cursor).toBeNull();

    // Pass two: the deposit lands, creating the ATA. The same signature shows
    // up under both streams — it is "the transaction that creates the USDC
    // account" per spec §4 — and the ATA must be backfilled, not baselined.
    ataExists = true;
    const second = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(second.written).toBe(1);

    const rows = await db.select().from(activities).where(eq(activities.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.txSignature).toBe(SIG);
  });

  /* Measured 23 October 2026: a token-account read every thirty seconds for each wallet with no cash yet. */
  it("asks for a USDC account on the first pass, then only once the wallet's own address has moved", async () => {
    const { db } = await seed();
    let lookups = 0;
    let moved = false;
    const history: ChainHistory = {
      tokenAccountsFor: () => {
        lookups += 1;
        return Promise.resolve(moved ? [USDC_ACCOUNT] : []);
      },
      signatures: (addr) => Promise.resolve(moved && (addr === WALLET || addr === USDC_ACCOUNT) ? [ref] : []),
      transaction: (signature) => Promise.resolve(signature === SIG ? deposit : null),
    };
    for (let i = 0; i < 3; i++) await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(lookups).toBe(1);

    // The deposit that opens the account names the wallet, so its own stream moves with it.
    moved = true;
    const pass = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(lookups).toBe(2);
    expect(pass.written).toBe(1);
  });

  it("writes a deposit once, and writes nothing at all on a second pass", async () => {
    const { db, userId } = await seed();
    // Put both streams behind the deposit, so the first pass has work to do.
    const [wallet] = await db.select().from(wallets).where(eq(wallets.address, WALLET));
    await db.insert(walletStreams).values([
      { walletId: wallet!.id, address: WALLET, cursor: "older" },
      { walletId: wallet!.id, address: USDC_ACCOUNT, cursor: "older" },
    ]);

    const history: ChainHistory = {
      tokenAccountsFor: () => Promise.resolve([USDC_ACCOUNT]),
      signatures: (address) => Promise.resolve(address === USDC_ACCOUNT ? [ref] : []),
      transaction: () => Promise.resolve(deposit),
    };

    const first = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(first.written).toBe(1);

    const rows = await db.select().from(activities).where(eq(activities.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe("transfer_in");
    expect(rows[0]!.title).toBe("Added cash");
    expect(rows[0]!.mint).toBe(USDC_MINT);
    expect(rows[0]!.txSignature).toBe(SIG);
    // The exact string, not a float round-trip: never a float for money.
    expect(rows[0]!.amountUsd).toBe("500.000000000000000000");
    expect(rows[0]!.occurredAt).toEqual(new Date(1_790_573_221 * 1000));

    // Replay the same window: the unique index must absorb it.
    await db.update(walletStreams).set({ cursor: "older" });
    const second = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(second.written).toBe(0);
    expect(await db.select().from(activities).where(eq(activities.userId, userId))).toHaveLength(1);
  });

  it("backfills a token stream discovered this pass, instead of losing what happened before it was found", async () => {
    const { db, userId } = await seed();
    const [wallet] = await db.select().from(wallets).where(eq(wallets.address, WALLET));
    // The wallet's own stream is already established; its USDC account has not
    // been discovered yet — this pass is the one that finds it.
    await db.insert(walletStreams).values({ walletId: wallet!.id, address: WALLET, cursor: "older" });

    const SIG_T = "sig-T-creates-the-ata";
    const SIG_U = "sig-U-second-deposit";
    const refT: SignatureRef = { signature: SIG_T, slot: 100, blockTime: 1_790_573_100, failed: false };
    const refU: SignatureRef = { signature: SIG_U, slot: 200, blockTime: 1_790_573_400, failed: false };
    const txT: TransactionDetail = {
      signature: SIG_T,
      blockTime: 1_790_573_100,
      succeeded: true,
      accountKeys: [],
      feeLamports: 0n,
      preLamports: [],
      postLamports: [],
      preTokens: [],
      postTokens: [{ mint: USDC_MINT, owner: WALLET, rawAmount: 300_000_000n, decimals: 6 }],
    };
    const txU: TransactionDetail = {
      signature: SIG_U,
      blockTime: 1_790_573_400,
      succeeded: true,
      accountKeys: [],
      feeLamports: 0n,
      preLamports: [],
      postLamports: [],
      preTokens: [{ mint: USDC_MINT, owner: WALLET, rawAmount: 300_000_000n, decimals: 6 }],
      postTokens: [{ mint: USDC_MINT, owner: WALLET, rawAmount: 500_000_000n, decimals: 6 }],
    };

    // The ATA's own signature history holds both: T, the transaction that
    // created and funded it, and U, a later deposit from someone else. Real
    // Solana indexes both under the ATA once it exists, but only T also shows
    // up under the wallet's own address — which is exactly why a stream
    // discovered this pass has to be walked in full rather than baselined to
    // its newest entry: baselining would record U as the starting point and
    // never emit it.
    const history: ChainHistory = {
      tokenAccountsFor: () => Promise.resolve([USDC_ACCOUNT]),
      signatures: (addr) => Promise.resolve(addr === USDC_ACCOUNT ? [refU, refT] : []),
      transaction: (sig) => Promise.resolve(sig === SIG_T ? txT : sig === SIG_U ? txU : null),
    };

    const summary = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(summary.written).toBe(2);

    const rows = await db.select().from(activities).where(eq(activities.userId, userId));
    expect(rows.map((r) => r.txSignature).sort()).toEqual([SIG_T, SIG_U].sort());

    const ataStream = await db.select().from(walletStreams).where(eq(walletStreams.address, USDC_ACCOUNT));
    expect(ataStream[0]!.cursor).toBe(SIG_U);
  });

  it("still backfills a stream discovered by a pass that then fails, instead of baselining it on retry", async () => {
    // This is the exact sequence f877820 was written to prevent, and the one
    // that broke it again: the stream row is discovered and committed, the
    // pass then dies before it can walk it, and a naive retry — one that
    // decides "backfill" from what this pass remembers rather than from what
    // is on disk — sees no memory of the discovery and baselines the stream
    // instead, silently dropping everything that funded it.
    const { db, userId } = await seed();
    const [wallet] = await db.select().from(wallets).where(eq(wallets.address, WALLET));
    await db.insert(walletStreams).values({ walletId: wallet!.id, address: WALLET, cursor: "older" });

    const SIG_T = "sig-T-creates-the-ata-retry";
    const SIG_U = "sig-U-second-deposit-retry";
    const refT: SignatureRef = { signature: SIG_T, slot: 100, blockTime: 1_790_573_100, failed: false };
    const refU: SignatureRef = { signature: SIG_U, slot: 200, blockTime: 1_790_573_400, failed: false };
    const txT: TransactionDetail = {
      signature: SIG_T,
      blockTime: 1_790_573_100,
      succeeded: true,
      accountKeys: [],
      feeLamports: 0n,
      preLamports: [],
      postLamports: [],
      preTokens: [],
      postTokens: [{ mint: USDC_MINT, owner: WALLET, rawAmount: 300_000_000n, decimals: 6 }],
    };
    const txU: TransactionDetail = {
      signature: SIG_U,
      blockTime: 1_790_573_400,
      succeeded: true,
      accountKeys: [],
      feeLamports: 0n,
      preLamports: [],
      postLamports: [],
      preTokens: [{ mint: USDC_MINT, owner: WALLET, rawAmount: 300_000_000n, decimals: 6 }],
      postTokens: [{ mint: USDC_MINT, owner: WALLET, rawAmount: 500_000_000n, decimals: 6 }],
    };

    // Fails once, on whichever signature is read first, then answers
    // correctly for the rest of this pass and every pass after it — a single
    // transient RPC error, not a permanently broken node.
    let failedOnce = false;
    const history: ChainHistory = {
      tokenAccountsFor: () => Promise.resolve([USDC_ACCOUNT]),
      signatures: (addr) => Promise.resolve(addr === USDC_ACCOUNT ? [refU, refT] : []),
      transaction: (sig) => {
        if (!failedOnce) {
          failedOnce = true;
          return Promise.resolve(null);
        }
        return Promise.resolve(sig === SIG_T ? txT : sig === SIG_U ? txU : null);
      },
    };

    // Pass one: the ATA is discovered and its stream row committed, but the
    // transaction read fails, so the pass throws and nothing else is written.
    const first = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(first.failed).toBe(1);
    expect(first.written).toBe(0);

    const ataAfterFirst = await db
      .select()
      .from(walletStreams)
      .where(eq(walletStreams.address, USDC_ACCOUNT));
    expect(ataAfterFirst).toHaveLength(1);
    expect(ataAfterFirst[0]!.cursor).toBeNull();

    // Pass two: the ATA's stream row already exists with a null cursor, so
    // this pass never re-runs discovery — it has to recognise the backfill
    // from that null cursor sitting next to the wallet's own already-advanced
    // one, not from any memory of pass one.
    const second = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(second.failed).toBe(0);
    expect(second.written).toBe(2);

    const rows = await db.select().from(activities).where(eq(activities.userId, userId));
    expect(rows.map((r) => r.txSignature).sort()).toEqual([SIG_T, SIG_U].sort());

    const ataAfterSecond = await db
      .select()
      .from(walletStreams)
      .where(eq(walletStreams.address, USDC_ACCOUNT));
    expect(ataAfterSecond[0]!.cursor).toBe(SIG_U);
  });

  it("baselines a linked wallet whose first pass failed, rather than backfilling its whole past", async () => {
    // A linked wallet arrives with years of USDC behind it. One refused read on
    // its first pass must not turn the retry into a backfill of all of it.
    const db = await testDb();
    const [user] = await db.insert(users).values({ privyUserId: "did:privy:linked" }).returning();
    await db.insert(wallets).values({
      userId: user!.id,
      address: WALLET,
      kind: "external",
      isPrimary: false,
      linkedAt: new Date(),
    });

    const OLD_A = "sig-old-deposit-a";
    const OLD_B = "sig-old-deposit-b";
    const refs: SignatureRef[] = [
      { signature: OLD_B, slot: 200, blockTime: 1_700_000_200, failed: false },
      { signature: OLD_A, slot: 100, blockTime: 1_700_000_100, failed: false },
    ];
    const old = (signature: string, before: bigint, after: bigint): TransactionDetail => ({
      signature,
      blockTime: 1_700_000_100,
      succeeded: true,
      accountKeys: [],
      feeLamports: 0n,
      preLamports: [],
      postLamports: [],
      preTokens: before === 0n ? [] : [{ mint: USDC_MINT, owner: WALLET, rawAmount: before, decimals: 6 }],
      postTokens: [{ mint: USDC_MINT, owner: WALLET, rawAmount: after, decimals: 6 }],
    });

    let refused = false;
    const history: ChainHistory = {
      tokenAccountsFor: () => Promise.resolve([USDC_ACCOUNT]),
      signatures: (addr) => {
        if (addr !== USDC_ACCOUNT) return Promise.resolve([]);
        if (!refused) {
          refused = true;
          return Promise.reject(new Error("429 from the public lane"));
        }
        return Promise.resolve(refs);
      },
      transaction: (sig) =>
        Promise.resolve(
          sig === OLD_A
            ? old(OLD_A, 0n, 100_000_000n)
            : sig === OLD_B
              ? old(OLD_B, 100_000_000n, 300_000_000n)
              : null,
        ),
    };

    const first = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(first.failed).toBe(1);

    const second = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });
    expect(second.failed).toBe(0);
    expect(second.written).toBe(0);
    expect(await db.select().from(activities)).toEqual([]);
    // Baselined at the newest signature: what arrives from now on is recorded, nothing before it.
    const [usdc] = await db.select().from(walletStreams).where(eq(walletStreams.address, USDC_ACCOUNT));
    expect(usdc!.cursor).toBe(OLD_B);
  });

  describe("which wallets a pass reads", () => {
    const OTHER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PQfuzkt";

    /** Two primary wallets, neither with anything on chain. */
    const two = async () => {
      const db = await testDb();
      for (const [i, address] of [WALLET, OTHER].entries()) {
        const [user] = await db
          .insert(users)
          .values({ privyUserId: `did:privy:u${i}` })
          .returning();
        await db.insert(wallets).values({ userId: user!.id, address, kind: "privy_embedded" });
      }
      return db;
    };

    const quiet = (asked: string[]): ChainHistory => ({
      tokenAccountsFor: () => Promise.resolve([]),
      signatures: (address) => {
        asked.push(address);
        return Promise.resolve([]);
      },
      transaction: () => Promise.resolve(null),
    });

    it("reads only the wallets that are due, and says which it read", async () => {
      const db = await two();
      const asked: string[] = [];
      const read: string[] = [];

      const summary = await syncAllWalletEvents(
        db,
        { history: quiet(asked), lendingProgram: KAMINO },
        { due: (address) => address === OTHER, read: (address) => void read.push(address) },
      );

      expect(asked).toEqual([OTHER]);
      expect(read).toEqual([OTHER]);
      // `wallets` counts the pass's work, not everyone on the books.
      expect(summary.wallets).toBe(1);
    });

    it("says a wallet was read even when reading it failed, so it is tried again", async () => {
      const db = await two();
      const read: string[] = [];

      const summary = await syncAllWalletEvents(
        db,
        {
          history: {
            tokenAccountsFor: () => Promise.resolve([]),
            signatures: () => Promise.reject(new Error("the node said no")),
            transaction: () => Promise.resolve(null),
          },
          lendingProgram: KAMINO,
        },
        { read: (address) => void read.push(address) },
      );

      expect(summary.failed).toBe(2);
      expect(read.sort()).toEqual([OTHER, WALLET].sort());
    });

    it("reads every wallet when nothing says otherwise", async () => {
      const db = await two();
      const asked: string[] = [];

      await syncAllWalletEvents(db, { history: quiet(asked), lendingProgram: KAMINO });

      expect(asked.sort()).toEqual([OTHER, WALLET].sort());
    });
  });

  it("leaves the cursor alone when a transaction cannot be fetched, so nothing is stepped over", async () => {
    const { db } = await seed();
    const [wallet] = await db.select().from(wallets).where(eq(wallets.address, WALLET));
    await db.insert(walletStreams).values({ walletId: wallet!.id, address: WALLET, cursor: "older" });

    const summary = await syncAllWalletEvents(db, {
      history: {
        tokenAccountsFor: () => Promise.resolve([]),
        signatures: (address) => Promise.resolve(address === WALLET ? [ref] : []),
        transaction: () => Promise.resolve(null),
      },
      lendingProgram: KAMINO,
    });

    expect(summary.failed).toBe(1);
    expect(summary.written).toBe(0);
    const streams = await db.select().from(walletStreams).where(eq(walletStreams.address, WALLET));
    expect(streams[0]!.cursor).toBe("older");
  });
});

describe("syncAllWalletEvents, linked wallets", () => {
  it("reads every followed wallet, a linked one included, and no unlinked one", async () => {
    const { db, userId } = await seed();
    await db.insert(wallets).values([
      { userId, address: "Phantom1", kind: "external", isPrimary: false },
      { userId, address: "Gone", kind: "external", isPrimary: false, unlinkedAt: new Date() },
    ]);
    const asked = new Set<string>();
    const history: ChainHistory = {
      tokenAccountsFor: () => Promise.resolve([]),
      signatures: (address) => (asked.add(address), Promise.resolve([])),
      transaction: () => Promise.resolve(null),
    };

    const summary = await syncAllWalletEvents(db, { history, lendingProgram: KAMINO });

    expect(summary.wallets).toBe(2);
    expect(asked.has(WALLET)).toBe(true);
    expect(asked.has("Phantom1")).toBe(true);
    expect(asked.has("Gone")).toBe(false);
  });
});

describe("syncAllWalletEvents, a wallet unlinked mid-pass", () => {
  /** A linked wallet behind one deposit, whose pass is interrupted while it reads the deposit. */
  const midPass = async (
    meanwhile: (db: Awaited<ReturnType<typeof testDb>>, walletId: string) => Promise<void>,
  ) => {
    const db = await testDb();
    const [user] = await db.insert(users).values({ privyUserId: "did:privy:midpass" }).returning();
    const userId = user!.id;
    await db.insert(wallets).values({ userId, address: "MercuryOwn", kind: "privy_embedded" });
    const [linked] = await db
      .insert(wallets)
      .values({ userId, address: WALLET, kind: "external", isPrimary: false, linkedAt: new Date(1_000) })
      .returning();
    const walletId = linked!.id;
    await db.insert(walletStreams).values([
      { walletId, address: WALLET, cursor: "older", checkedAt: new Date(1_000) },
      { walletId, address: USDC_ACCOUNT, cursor: "older", checkedAt: new Date(1_000) },
    ]);
    const history: ChainHistory = {
      tokenAccountsFor: () => Promise.resolve([USDC_ACCOUNT]),
      signatures: (address) => Promise.resolve(address === USDC_ACCOUNT ? [ref] : []),
      transaction: async () => {
        await meanwhile(db, walletId);
        return deposit;
      },
    };
    await syncAllWalletEvents(db, {
      history,
      lendingProgram: KAMINO,
      now: () => new Date(1_790_573_221 * 1000 + 60_000),
    });
    const streams = await db.select().from(walletStreams).where(eq(walletStreams.walletId, walletId));
    return {
      feed: await db.select().from(activities).where(eq(activities.walletId, walletId)),
      inbox: await db.select().from(notifications).where(eq(notifications.userId, userId)),
      streams: streams
        .map((r) => ({ address: r.address, cursor: r.cursor }))
        .sort((a, b) => a.address.localeCompare(b.address)),
    };
  };

  it("writes nothing for a wallet unlinked while its pass was reading", async () => {
    const after = await midPass(async (db, id) => {
      await db.update(wallets).set({ unlinkedAt: new Date() }).where(eq(wallets.id, id));
    });
    expect(after.feed).toEqual([]);
    expect(after.inbox).toEqual([]);
    expect(after.streams.map((r) => r.cursor)).toEqual(["older", "older"]);
  });

  it("writes no old cursor onto the streams of a wallet unlinked and linked again while its pass was reading", async () => {
    const after = await midPass(async (db, id) => {
      // Linked again: the streams reset to start from the new link, and a new pass has made them afresh.
      await db
        .update(wallets)
        .set({ unlinkedAt: null, linkedAt: new Date(2_000) })
        .where(eq(wallets.id, id));
      await db.delete(walletStreams).where(eq(walletStreams.walletId, id));
      await db.insert(walletStreams).values([
        { walletId: id, address: WALLET },
        { walletId: id, address: USDC_ACCOUNT },
      ]);
    });
    expect(after.feed).toEqual([]);
    expect(after.streams.map((r) => r.cursor)).toEqual([null, null]);
  });
});

describe("syncAllWalletEvents, a move between the person's own wallets", () => {
  it("writes a move into the Mercury wallet from a linked one, and tells nobody: they made it", async () => {
    const { db, userId } = await seed();
    const PHANTOM = "FMVHP1xw6ZHB9zLGyrJeeAvEzCBgouH8bPzdkYqq2C5W";
    await db
      .insert(wallets)
      .values({ userId, address: PHANTOM, kind: "external", isPrimary: false, label: "Phantom" });
    const [mercury] = await db.select().from(wallets).where(eq(wallets.address, WALLET));
    await db.insert(walletStreams).values([
      { walletId: mercury!.id, address: WALLET, cursor: "older" },
      { walletId: mercury!.id, address: USDC_ACCOUNT, cursor: "older" },
    ]);
    const moved: TransactionDetail = {
      ...deposit,
      preTokens: [{ mint: USDC_MINT, owner: PHANTOM, rawAmount: 500_000_000n, decimals: 6 }],
      postTokens: [
        { mint: USDC_MINT, owner: PHANTOM, rawAmount: 0n, decimals: 6 },
        { mint: USDC_MINT, owner: WALLET, rawAmount: 500_000_000n, decimals: 6 },
      ],
    };
    const history: ChainHistory = {
      tokenAccountsFor: () => Promise.resolve([USDC_ACCOUNT]),
      signatures: (address) => Promise.resolve(address === USDC_ACCOUNT ? [ref] : []),
      transaction: () => Promise.resolve(moved),
    };

    await syncAllWalletEvents(
      db,
      {
        history,
        lendingProgram: KAMINO,
        now: () => new Date(1_790_573_221 * 1000 + 60_000),
      },
      // The Mercury wallet's pass: where "money in" would have been told.
      { due: (a) => a === WALLET },
    );

    const [row] = await db.select().from(activities).where(eq(activities.walletId, mercury!.id));
    expect([row!.kind, row!.title, row!.amountUsd]).toEqual([
      "transfer_in",
      "Moved from Phantom",
      "500.000000000000000000",
    ]);
    expect(await db.select().from(notifications)).toHaveLength(0);
  });
});
