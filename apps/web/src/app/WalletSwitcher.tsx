import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { AnimatePresence, LayoutGroup, motion, useReducedMotion, type Variants } from "motion/react";
import { usd, walletCards, walletSeries, walletSlices, type Series } from "@mercury/view";
import { actingLabel, ALL_WALLETS, useActingWallet, type WalletChoice } from "../api/acting-wallet";
import { useAllWalletsPortfolio, usePortfolioSummary } from "../api/hooks";
import { shortAddress, walletName } from "../api/wallets";
import { EASE } from "../motion/config";
import { Check, ChevronDown, Cog } from "../ui/icons";
import { usePanels } from "./Panels";
import { seriesColor } from "./portfolio/Wallets";

/** One row of the menu: a wallet, or every wallet together. */
interface Option {
  readonly choice: WalletChoice;
  readonly key: string;
  readonly name: string;
  readonly sub: string;
  /** The sub-line is an address, set in mono like every identifier. */
  readonly address: boolean;
  readonly color: string;
  readonly value: number | null;
}

/** The pieces of a conic fill: each wallet's colour for its share of everything held. */
const conic = (parts: readonly { color: string; value: number }[]): string => {
  const held = parts.filter((p) => p.value > 0);
  const total = held.reduce((s, p) => s + p.value, 0);
  const use = total > 0 ? held : parts.map((p) => ({ ...p, value: 1 }));
  const sum = use.reduce((s, p) => s + p.value, 0);
  let at = 0;
  const stops = use.map((p) => {
    const from = (at / sum) * 360;
    at += p.value;
    return `${p.color} ${from}deg ${(at / sum) * 360}deg`;
  });
  return `conic-gradient(${stops.join(", ")})`;
};

/**
 * A wallet's mark, in the colour it wears in the Wallets ring on Home: a dot
 * on a tint of its own colour. Every wallet together is that ring in small.
 */
const Mark = ({ color, ring }: { color: string; ring: string | null }) =>
  ring === null ? (
    <span
      aria-hidden
      className="grid size-8 shrink-0 place-items-center rounded-full"
      style={{ background: `color-mix(in oklab, ${color} 14%, white)` }}
    >
      <span className="size-2.5 rounded-full" style={{ background: color }} />
    </span>
  ) : (
    <span
      aria-hidden
      className="relative grid size-8 shrink-0 place-items-center rounded-full"
      style={{ background: ring }}
    >
      <span className="size-[18px] rounded-full bg-white" />
    </span>
  );

const panel: Variants = {
  shut: { opacity: 0, y: -6, scale: 0.97 },
  open: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { duration: 0.24, ease: EASE, staggerChildren: 0.03, delayChildren: 0.04 },
  },
  gone: { opacity: 0, y: -4, scale: 0.98, transition: { duration: 0.12, ease: "easeIn" } },
};

const row: Variants = {
  shut: { opacity: 0, y: 4 },
  open: { opacity: 1, y: 0, transition: { duration: 0.22, ease: EASE } },
  gone: { opacity: 0, transition: { duration: 0.08 } },
};

/**
 * Which wallet the app shows, in the header on every screen: "Mercury", each
 * linked wallet, and "All wallets". Not there until something is linked, so
 * nobody with one wallet is asked to choose between it and itself.
 *
 * Each wallet wears the colour it has in the Wallets ring, with what it holds
 * beside it. Choosing one rolls the name in the header over to it, so the
 * change of wallet is seen where the eye already is.
 */
export const WalletSwitcher = () => {
  const { acting, choose, linked, wallets } = useActingWallet();
  const panels = usePanels();
  const still = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const items = useRef<(HTMLButtonElement | null)[]>([]);

  // What each wallet holds: from the database, and live only if Home already read it. Nothing on
  // the chain is read for the header.
  const summary = usePortfolioSummary(linked.length > 0);
  const live = useAllWalletsPortfolio(false);
  const slices = summary.data === undefined ? [] : walletSlices(walletCards(summary.data, live.data));
  const byId = new Map(slices.map((s) => [s.id, s]));

  let linkedIndex = 0;
  const marks = wallets.map((w) => {
    const series: Series | null = walletSeries(w, w.isPrimary ? 0 : linkedIndex++);
    const held = byId.get(w.id);
    return { wallet: w, color: seriesColor(series), value: held === undefined ? null : held.value };
  });
  const ring = conic(marks.map((m) => ({ color: m.color, value: m.value ?? 0 })));
  const total = slices.length === 0 ? null : slices.reduce((s, w) => s + (w.value > 0 ? w.value : 0), 0);

  const options: readonly Option[] = [
    ...marks.map(({ wallet: w, color, value }) => ({
      choice: w.isPrimary ? null : w.id,
      key: w.id,
      name: w.isPrimary ? "Mercury" : walletName(w),
      // An unnamed wallet is already called by its address; its second line says what it is instead.
      sub: w.isPrimary ? "Your Mercury wallet" : w.label === null ? "Linked wallet" : shortAddress(w.address),
      address: !w.isPrimary && w.label !== null,
      color,
      value,
    })),
    {
      choice: ALL_WALLETS,
      key: ALL_WALLETS,
      name: "All wallets",
      sub: "Everything together, to look at",
      address: false,
      color: "",
      value: total,
    },
  ];
  const current: WalletChoice =
    acting.kind === "all" ? ALL_WALLETS : acting.kind === "linked" ? acting.wallet.id : null;
  const chosen = options.find((o) => o.choice === current) ?? options[0]!;
  // The wallets, then "Manage wallets": every row the keyboard walks through.
  const count = options.length + 1;

  const close = (focusTrigger: boolean) => {
    setOpen(false);
    if (focusTrigger) trigger.current?.focus();
  };

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  // Opening puts the keyboard on the wallet being shown, as a native select does.
  useEffect(() => {
    if (open) items.current[active]?.focus();
  }, [open, active]);

  if (linked.length === 0) return null;

  const openMenu = () => {
    setActive(
      Math.max(
        0,
        options.findIndex((o) => o.choice === current),
      ),
    );
    setOpen(true);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key as "ArrowDown" | "ArrowUp"];
    if (step !== undefined) {
      e.preventDefault();
      setActive((i) => (i + step + count) % count);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      setActive(e.key === "Home" ? 0 : count - 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const pick = (o: Option) => {
    close(true);
    choose(o.choice);
  };

  return (
    <div ref={box} className="relative min-w-0">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Showing ${actingLabel(acting)}. Choose a wallet`}
        onClick={() => (open ? close(false) : openMenu())}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            openMenu();
          }
        }}
        className="flex h-9 max-w-[200px] min-w-0 items-center gap-2 rounded-lg bg-white px-3 text-[13px] font-medium text-ds-ink transition-colors hover:bg-white/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-link max-sm:h-10 max-sm:max-w-full max-sm:px-2.5"
      >
        <AnimatePresence initial={false} mode="popLayout">
          <motion.span
            key={`dot-${chosen.key}`}
            aria-hidden
            initial={{ scale: 0.4, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.4, opacity: 0 }}
            transition={{ duration: 0.28, ease: EASE }}
            className="size-2.5 shrink-0 rounded-full"
            style={{ background: chosen.choice === ALL_WALLETS ? ring : chosen.color }}
          />
        </AnimatePresence>
        {/* The name rolls over to the wallet chosen: the old one up and away, the new one up from below. */}
        <span className="relative flex h-[18px] min-w-0 items-center overflow-hidden">
          <AnimatePresence initial={false} mode="popLayout">
            <motion.span
              key={`name-${chosen.key}`}
              initial={{ y: 16, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: -16, opacity: 0 }}
              transition={{ duration: 0.34, ease: EASE }}
              className="block truncate"
            >
              {actingLabel(acting)}
            </motion.span>
          </AnimatePresence>
        </span>
        <motion.span
          aria-hidden
          animate={{ rotate: open ? 180 : 0 }}
          transition={{ duration: 0.22, ease: EASE }}
          className="inline-flex shrink-0 text-ds-chevron"
        >
          <ChevronDown className="size-3.5" />
        </motion.span>
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="menu"
            aria-label="Wallets"
            onKeyDown={onKeyDown}
            variants={panel}
            initial="shut"
            animate="open"
            exit="gone"
            className="absolute top-[calc(100%+8px)] right-0 z-40 w-[320px] origin-top-right rounded-[14px] bg-white p-1.5 shadow-[0_6px_20px_rgb(23_23_23/0.12)] outline outline-1 outline-black/[0.06] max-sm:fixed max-sm:inset-x-4 max-sm:top-[66px] max-sm:w-auto max-sm:origin-top"
          >
            <LayoutGroup id="wallet-switcher">
              {options.map((o, i) => {
                const selected = o.choice === current;
                const last = o.choice === ALL_WALLETS;
                return (
                  <motion.div key={o.key} variants={row}>
                    {/* Every wallet together is a different kind of choice: for looking, not acting. */}
                    {last && <div aria-hidden className="mx-3 my-1.5 h-px bg-ds-divider" />}
                    <button
                      ref={(el) => {
                        items.current[i] = el;
                      }}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      tabIndex={i === active ? 0 : -1}
                      onPointerEnter={() => setActive(i)}
                      onFocus={() => setActive(i)}
                      onClick={() => pick(o)}
                      className="relative flex w-full items-center gap-3 rounded-[10px] px-2.5 py-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ds-link"
                    >
                      {i === active && (
                        <motion.span
                          layoutId="wallet-switcher-hover"
                          aria-hidden
                          transition={
                            still ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 40 }
                          }
                          className="absolute inset-0 rounded-[10px] bg-ds-panel"
                        />
                      )}
                      <span className="relative">
                        <Mark color={o.color} ring={last ? ring : null} />
                      </span>
                      <span className="relative min-w-0 flex-1">
                        <span className="block truncate text-[14px] leading-5 font-medium text-ds-ink">
                          {o.name}
                        </span>
                        <span
                          className={`block truncate leading-4 text-ds-muted ${o.address ? "font-mono text-[11px]" : "text-[12px]"}`}
                        >
                          {o.sub}
                        </span>
                      </span>
                      {o.value !== null && (
                        <span className="relative shrink-0 text-[13px] font-medium text-ds-ink">
                          {usd(o.value, 0)}
                        </span>
                      )}
                      <span className="relative grid size-4 shrink-0 place-items-center">
                        {selected && (
                          <motion.span
                            initial={{ scale: 0.5, opacity: 0 }}
                            animate={{ scale: 1, opacity: 1 }}
                            transition={{ duration: 0.2, ease: EASE }}
                            className="text-ds-link"
                          >
                            <Check className="size-4" />
                          </motion.span>
                        )}
                      </span>
                    </button>
                  </motion.div>
                );
              })}

              <motion.div variants={row}>
                <div aria-hidden className="mx-3 my-1.5 h-px bg-ds-divider" />
                <button
                  ref={(el) => {
                    items.current[options.length] = el;
                  }}
                  type="button"
                  role="menuitem"
                  tabIndex={active === options.length ? 0 : -1}
                  onPointerEnter={() => setActive(options.length)}
                  onFocus={() => setActive(options.length)}
                  onClick={() => {
                    close(false);
                    panels.linkedWallets();
                  }}
                  className="relative flex w-full items-center gap-3 rounded-[10px] px-2.5 py-2 text-left text-[13px] font-medium text-ds-muted outline-none hover:text-ds-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ds-link"
                >
                  {active === options.length && (
                    <motion.span
                      layoutId="wallet-switcher-hover"
                      aria-hidden
                      transition={still ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 40 }}
                      className="absolute inset-0 rounded-[10px] bg-ds-panel"
                    />
                  )}
                  <span className="relative grid size-8 shrink-0 place-items-center">
                    <Cog className="size-4" />
                  </span>
                  <span className="relative">Manage wallets</span>
                </button>
              </motion.div>
            </LayoutGroup>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
