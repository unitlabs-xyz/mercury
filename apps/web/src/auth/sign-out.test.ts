import { afterEach, describe, expect, it, vi } from "vitest";

const storage = (initial: Record<string, string> = {}) => {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
    items,
  };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("forgetAccount", () => {
  it("clears the reads and the wallet chosen, however the session ended", async () => {
    const session = storage({ "mercury.wallet": "phantom" });
    vi.stubGlobal("sessionStorage", session);
    vi.stubGlobal("localStorage", storage());
    vi.resetModules();
    const { forgetAccount, sessionEnded } = await import("./sign-out");
    const { chosenWallet } = await import("../api/wallet-choice");
    expect(sessionEnded(true, false)).toBe(true);
    expect(sessionEnded(false, false)).toBe(false);
    expect(sessionEnded(true, true)).toBe(false);

    let cleared = 0;
    forgetAccount({ clear: () => void (cleared += 1) });
    expect(cleared).toBe(1);
    expect(chosenWallet()).toBeNull();
    expect(session.items.has("mercury.wallet")).toBe(false);
  });
});
