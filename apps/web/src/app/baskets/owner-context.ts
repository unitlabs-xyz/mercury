import type { Acting } from "../../api/acting-wallet";

/**
 * Whose basket page this is: the basket, the person, their Mercury wallet and
 * the wallet chosen. When it changes, everything prepared on the page is
 * dropped. The wallet chosen is part of it: an exit prepared for a linked
 * wallet, kept after switching to the Mercury wallet, would be signed by Privy
 * for terms that only the linked wallet can authorise.
 */
export const basketOwnerContext = (
  slug: string,
  userId: string | undefined,
  embeddedAddress: string | undefined,
  acting: Acting,
): string => {
  const chosen = acting.kind === "all" ? "all" : (acting.wallet?.id ?? "mercury");
  return `${slug}:${userId ?? ""}:${embeddedAddress ?? ""}:${chosen}`;
};
