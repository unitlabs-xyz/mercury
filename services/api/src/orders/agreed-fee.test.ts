import { describe, expect, it } from "vitest";
import { D } from "@mercury/core";
import { agreedFee } from "./agreed-fee.js";

describe("agreedFee", () => {
  it("is this build's fee for an order with no build out yet", () => {
    expect(agreedFee({ status: "pending", mercuryFeeUsd: null }, D("0.51")).toString()).toBe("0.51");
  });

  it("keeps the lowest of the builds handed out, so an earlier one signed late still settles", () => {
    // Built at $100 ($0.50), built again at $102 ($0.51): the first, signed after, paid $0.50.
    expect(agreedFee({ status: "executing", mercuryFeeUsd: "0.5" }, D("0.51")).toString()).toBe("0.5");
    expect(agreedFee({ status: "executing", mercuryFeeUsd: "0.51" }, D("0.5")).toString()).toBe("0.5");
  });

  it("starts afresh once the order went back to pending, its earlier build never sent", () => {
    expect(agreedFee({ status: "pending", mercuryFeeUsd: "0.4" }, D("0.51")).toString()).toBe("0.51");
  });
});
