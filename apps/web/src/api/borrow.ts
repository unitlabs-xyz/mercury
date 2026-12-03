import { useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "./client";
import { useSignedIn } from "./hooks";
import { whileActive } from "./idle";
import { ALL_WALLETS, chosenWallet, subscribeChoice } from "./wallet-choice";
import { refreshAfterChain } from "./settle";
import { claimWallet, forgetConfirm, rememberConfirm, usePendingConfirms } from "./pending-confirm";
import { useTransactionSigner } from "./signer";
import { borrowFromWire, type BorrowIntent, type BorrowWire } from "@mercury/view";

/* The position's shape and its reading off the wire are shared with the phone. */
export type { Borrow, BorrowIntent, BorrowRow, Health } from "@mercury/view";

const KIND = "loan";

type SentLoan = { signature: string; action: BorrowIntent; wallet?: string };

const confirmSentLoan = ({ signature, action, wallet }: SentLoan) =>
  apiFetch("/v1/borrow/confirm", {
    method: "POST",
    headers: claimWallet({ signature, ...(wallet === undefined ? {} : { wallet }) }),
    body: JSON.stringify({ signature, action }),
  });

/**
 * The account's Kamino position and what it can spend: cash plus what it could borrow.
 *
 * `read: false` asks for nothing and only listens, as `usePortfolio`'s does: the loan
 * alarm on every page, for a wallet that owes nothing, has no loan to read.
 */
export const useBorrow = (opts: { readonly read?: boolean } = {}) => {
  const signedIn = useSignedIn();
  // A loan is one wallet's: every wallet at once has no position to read, and the server says so with a 400.
  const all = useSyncExternalStore(subscribeChoice, chosenWallet, chosenWallet) === ALL_WALLETS;
  return useQuery({
    queryKey: ["api", "borrow"],
    queryFn: async () => borrowFromWire(await apiFetch<BorrowWire>("/v1/borrow")),
    enabled: signedIn && !all && opts.read !== false,
    staleTime: 20_000,
    ...whileActive(60_000),
  });
};

const toBytes = (b64: string) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/**
 * One borrowing action, end to end: the server checks it against the safety
 * target and builds unsigned transactions, the embedded wallet signs each, and
 * the server broadcasts them in order, waiting for each to confirm. A first
 * action opens the Kamino account in the same transaction, so a first-time
 * borrower signs once too. Mercury pays for that account in the Mercury
 * wallet; a linked wallet pays for its own, in SOL.
 */
export const useBorrowAction = () => {
  const qc = useQueryClient();
  // The wallet chosen signs: the Mercury wallet through Privy, a linked one in its own pop-up.
  const signer = useTransactionSigner();

  const mutation = useMutation({
    mutationFn: async (intent: BorrowIntent) => {
      const built = await apiFetch<{ transactions: string[]; firstTime: boolean }>(
        "/v1/borrow/transactions",
        {
          method: "POST",
          body: JSON.stringify(intent),
        },
      );
      const signatures: string[] = [];
      for (const tx of built.transactions) {
        const signedTransaction = await signer.sign(toBytes(tx));
        const sent = await apiFetch<{
          signature: string;
          status: string;
          ok?: boolean;
          error?: string | null;
          logs?: string[];
        }>("/v1/transactions/send", {
          method: "POST",
          body: JSON.stringify({ transaction: toBase64(signedTransaction) }),
        }).catch((e: unknown) => {
          // A failed simulation answers 422 with the program's own reason in the body.
          throw e instanceof Error ? e : new Error("The transaction failed.");
        });
        if (sent.status === "failed") throw new Error(sent.error ?? "The transaction failed on chain.");
        signatures.push(sent.signature);
      }

      /*
       * Tell the server what just happened.
       *
       * Nothing else can. Kamino pays into this wallet, so every job watching
       * balances sees a loan as cash arriving; only the client knows it asked
       * to borrow $500 against SPYx rather than receive $500 from a friend.
       *
       * The last signature is the action's own. There is only one today, but a
       * server that ever sends setup apart again would send it first, and setup
       * moves nothing and has nothing to record.
       *
       * Deliberately not awaited into the result, and deliberately swallowed:
       * the money has already moved. A confirm that fails costs a row in the
       * feed, and throwing here would tell somebody their borrow failed when it
       * did not.
       */
      const signature = signatures.at(-1);
      if (signature !== undefined) {
        /*
         * Kept before the attempt and keyed by its own signature, so a borrow
         * followed by a repay followed by a withdrawal keeps all three.
         */
        rememberConfirm(KIND, { signature, action: intent });
        await confirmSentLoan({ signature, action: intent })
          .then(() => forgetConfirm(KIND, signature))
          .catch(() => undefined);
      }

      return { signatures };
    },
    onSettled: () => {
      refreshAfterChain(qc);
    },
  });

  /* Same race the buy sheet waits out: Privy fills the wallet list a beat
     after load, and an empty list there is not a missing wallet. */
  const walletReady = signer.walletReady;

  /* Loans whose confirm the node was too slow to answer. Nothing else records one. */
  usePendingConfirms<SentLoan>(KIND, confirmSentLoan, {
    paused: mutation.isPending,
    onSettled: () => refreshAfterChain(qc),
  });

  return { ...mutation, walletReady, approver: signer.approver };
};
