import { forgetChosenWallet } from "../api/wallet-choice";

/**
 * Whether a session just ended: signed in a moment ago, and not now. However
 * it ended: the Sign out button, a session that expired, or Privy signing out
 * in another tab.
 */
export const sessionEnded = (wasSignedIn: boolean, authenticated: boolean): boolean =>
  wasSignedIn && !authenticated;

/**
 * Forgets the account that was signed in: its reads, which are keyed by what
 * they are rather than whose, and the wallet chosen in it, so the next sign-in
 * in this tab starts on the Mercury wallet rather than sending the last
 * person's wallet with its first request.
 */
export const forgetAccount = (queries: { clear(): void }): void => {
  queries.clear();
  forgetChosenWallet();
};
