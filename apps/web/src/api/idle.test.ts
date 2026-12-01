import { describe, expect, it } from "vitest";
import { IDLE_AFTER_MS, isIdle, noteInput, onWake } from "./idle";

describe("whether anybody is using the page", () => {
  const T = Date.parse("2026-12-01T09:00:00Z");

  it("is in use for five minutes after any input, and idle from then", () => {
    noteInput(T);
    expect(isIdle(T + IDLE_AFTER_MS - 1)).toBe(false);
    expect(isIdle(T + IDLE_AFTER_MS)).toBe(true);
  });

  it("wakes once on the first input after going idle, and not on every input", () => {
    noteInput(T);
    let woken = 0;
    const stop = onWake(() => woken++);

    noteInput(T + 1_000);
    expect(woken).toBe(0);

    noteInput(T + 1_000 + IDLE_AFTER_MS);
    noteInput(T + 2_000 + IDLE_AFTER_MS);
    expect(woken).toBe(1);

    stop();
    noteInput(T + 10 * IDLE_AFTER_MS);
    expect(woken).toBe(1);
  });
});
