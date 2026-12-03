import type { Health, BorrowSummary } from "./capacity.js";

/** What to tell somebody, in the words they will read on a phone. */
export interface Alert {
  readonly health: Health;
  readonly subject: string;
  readonly body: string;
  /**
   * For the feed, where there is no room for the body: a label, as every row's
   * title is. The mail is written to somebody and says "your"; the feed does not.
   */
  readonly title: string;
}

/** Worst last. A move up this list is worth interrupting somebody for. */
const SEVERITY: readonly Health[] = ["healthy", "over_limit", "margin_call", "liquidation"];

export const rank = (h: Health): number => SEVERITY.indexOf(h);

const money = (n: number): string =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });

const percent = (n: number): string => `${Math.round(n * 100)}%`;

/**
 * Whether this loan's owner needs to hear from us, and what about.
 *
 * Only a move to a worse state qualifies. A loan does not cross a line and then
 * sit there for a minute — it sits there for hours, and a five-minute job that
 * spoke every time would send the same sentence a hundred times before lunch.
 * Somebody warned constantly stops reading, and the one message that mattered
 * arrives in a thread they have learned to ignore.
 *
 * Recovery is silent on purpose. "Your loan is healthy again" is pleasant and
 * it is not urgent, and every message that is not urgent makes the urgent ones
 * cheaper to ignore. What recovery does is reset the mark, so that falling back
 * into trouble is worth saying again.
 */
export const alertFor = (
  told: Health | null,
  summary: Pick<
    BorrowSummary,
    "health" | "debtUsd" | "repayToClearMarginCallUsd" | "overTargetUsd" | "safeUntilDrop"
  >,
): Alert | null => {
  const now = summary.health;
  if (now === "healthy") return null;
  // Nothing new to say: they already know about this, or worse.
  if (told !== null && rank(now) <= rank(told)) return null;

  const owed = money(Number(summary.debtUsd));
  const cushion = summary.safeUntilDrop === null ? null : percent(Number(summary.safeUntilDrop));

  switch (now) {
    case "liquidation":
      return {
        health: now,
        title: "Liquidation in progress",
        subject: "Your collateral is being sold",
        body:
          `Your loan of ${owed} has reached the point where Kamino sells the stock behind it, ` +
          `and that is happening now. Repaying stops it. Nothing else will.`,
      };
    case "margin_call":
      return {
        health: now,
        title: "Liquidation risk",
        subject: "Repay now, or your shares will be sold",
        body:
          `Your stocks have fallen far enough that your loan of ${owed} is close to the point ` +
          `where Kamino sells them. Repaying ${money(Number(summary.repayToClearMarginCallUsd))} ` +
          `clears it. ` +
          (cushion === null
            ? "There is very little room left."
            : `A further fall of about ${cushion} would start the sale.`),
      };
    case "over_limit":
      return {
        health: now,
        title: "Loan over limit",
        subject: "Your loan is past its safe limit",
        body:
          `Your stocks have fallen and your loan of ${owed} is now past the limit we lend to. ` +
          `Nothing is being sold — Kamino's own line is further out — but borrowing more and ` +
          `withdrawing stock are paused until you repay ` +
          `${money(Number(summary.overTargetUsd))} or pledge more.`,
      };
  }
};

/**
 * The mark to store after a pass.
 *
 * A loan back inside the limit clears it, so that falling out again is worth
 * saying. A loan we could not reach its owner about keeps the old mark, so the
 * next pass tries again rather than counting silence as having told them.
 */
export const markAfter = (told: Health | null, current: Health, delivered: boolean): Health | null =>
  current === "healthy" ? "healthy" : delivered ? current : told;

/** The wallet a loan is in, as much as an alert needs to name it. */
export interface LoanWallet {
  readonly kind: "privy_embedded" | "external";
  readonly label: string | null;
  readonly address: string;
  /** Whether the account has a linked wallet too: then a loan in the Mercury wallet is named as well. */
  readonly accountHasLinked?: boolean;
}

/** A linked wallet's name: what the person called it, or its first and last four characters. */
export const loanWalletName = (wallet: Pick<LoanWallet, "label" | "address">): string =>
  wallet.label ??
  (wallet.address.length <= 10
    ? wallet.address
    : `${wallet.address.slice(0, 4)}…${wallet.address.slice(-4)}`);

/**
 * An alert about a loan in a linked wallet, said as one.
 *
 * Named, because the person may have a loan in more than one wallet and has to
 * know which to repay. And told where it can be done: Mercury builds the repay
 * or the collateral on the web, and the linked wallet approves it in its own
 * pop-up, which the phone cannot ask for.
 *
 * A loan in the Mercury wallet reads as it always has for someone with only
 * that wallet, and is named too once they have linked another: with a loan in
 * each, "your loan" no longer says which.
 */
export const forWallet = (alert: Alert, wallet: LoanWallet): Alert => {
  if (wallet.kind !== "external") {
    if (wallet.accountHasLinked !== true) return alert;
    return {
      ...alert,
      title: `${alert.title} · Mercury wallet`,
      subject: `${alert.subject} (Mercury wallet)`,
      body: `${alert.body} This loan is in your Mercury wallet.`,
    };
  }
  const name = loanWalletName(wallet);
  return {
    ...alert,
    title: `${alert.title} · ${name}`,
    subject: `${alert.subject} (${name})`,
    body:
      `${alert.body} This loan is in your linked wallet ${name}. ` +
      `Repay or add collateral from Mercury on the web, where ${name} approves it, to avoid liquidation.`,
  };
};
