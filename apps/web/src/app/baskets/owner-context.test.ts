import { describe, expect, it } from "vitest";
import { basketOwnerContext } from "./owner-context";
import type { AccountWallet } from "../../api/wallets";

const wallet = (id: string, isPrimary: boolean): AccountWallet => ({
  id,
  address: `${id}-address`,
  kind: isPrimary ? "privy_embedded" : "external",
  isPrimary,
  label: null,
  linkedAt: isPrimary ? null : "2026-11-21T10:00:00.000Z",
});

describe("basketOwnerContext", () => {
  it("changes when the wallet chosen changes, so an exit prepared for one is never signed by another", () => {
    const asLinked = basketOwnerContext("nvidia", "u", "M", {
      kind: "linked",
      wallet: wallet("phantom", false),
    });
    const asMercury = basketOwnerContext("nvidia", "u", "M", {
      kind: "mercury",
      wallet: wallet("mercury", true),
    });
    expect(asLinked).not.toBe(asMercury);
  });

  it("stays the same while nothing about whose page it is changes", () => {
    const acting = { kind: "linked", wallet: wallet("phantom", false) } as const;
    expect(basketOwnerContext("nvidia", "u", "M", acting)).toBe(
      basketOwnerContext("nvidia", "u", "M", acting),
    );
  });
});
