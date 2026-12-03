/**
 * Whether anybody is using the page: input within the last five minutes.
 *
 * A background tab already stops polling, since React Query pauses intervals
 * while the document is hidden. A visible tab nobody touches, such as a
 * dashboard left on a second screen, went on reading the chain every thirty
 * seconds all day for nobody. Polls built with `whileActive` stop once the
 * page is idle, and the first input after it reads them all again at once,
 * which also starts them polling again.
 */
export const IDLE_AFTER_MS = 5 * 60_000;

let lastInput = Date.now();
const wakers = new Set<() => void>();

/** No input for `IDLE_AFTER_MS`. */
export const isIdle = (now: number = Date.now()): boolean => now - lastInput >= IDLE_AFTER_MS;

/** Told when input arrives after the page had gone idle. Returns the way to stop being told. */
export const onWake = (fn: () => void): (() => void) => {
  wakers.add(fn);
  return () => void wakers.delete(fn);
};

/** Input arrived. Waking from idle tells `onWake`; any other input only moves the clock. */
export const noteInput = (now: number = Date.now()): void => {
  const was = isIdle(now);
  lastInput = now;
  if (was) for (const fn of wakers) fn();
};

if (typeof window !== "undefined") {
  // Capture, so input inside any element counts, scrolling included, which does not bubble.
  for (const type of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"]) {
    window.addEventListener(type, () => noteInput(), { capture: true, passive: true });
  }
}

/** What marks a query as one of these, so a wake reads exactly them again. */
export const PAUSES_WHEN_IDLE = "pausesWhenIdle";

/**
 * A poll every `ms` that stops while the page is idle. React Query works out
 * the next interval after every read, so the poll after an idle page's last
 * read is never scheduled. The `meta` lets a wake find these queries and read
 * them again, since a stopped poll restarts only on a read of its own.
 */
export const whileActive = (ms: number) =>
  ({
    refetchInterval: (): number | false => (isIdle() ? false : ms),
    meta: { [PAUSES_WHEN_IDLE]: true },
  }) as const;
