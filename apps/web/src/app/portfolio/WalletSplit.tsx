import { useState } from "react";
import { arcs, ringPath, sharePct, usd, walletCards, walletSlices, type WalletSlice } from "@mercury/view";
import { useActingWallet } from "../../api/acting-wallet";
import { useAllWalletsPortfolio, usePortfolioSummary } from "../../api/hooks";
import { RailHead } from "../../ui/ds";
import { Move } from "./HexAllocation";
import { Skeleton } from "./ui";
import { seriesColor } from "./Wallets";

const SIZE = 208;
const GEOMETRY = { cx: SIZE / 2, cy: SIZE / 2, outer: 100, inner: 76 };

/** Today's move in dollars, from the wallet's value and its percentage change; null when there is none. */
const moveOf = (s: WalletSlice): number | null =>
  s.changePct === null ? null : s.value - s.value / (1 + Number(s.changePct) / 100);

/**
 * Where the money sits by wallet, built like Allocation: the title with the
 * total beside it, a ring with a piece per wallet, then the legend. Only once
 * a wallet is linked; with the Mercury wallet alone there is nothing to split.
 */
export const WalletSplit = () => {
  const { linked } = useActingWallet();
  const any = linked.length > 0;
  const summary = usePortfolioSummary(any);
  const live = useAllWalletsPortfolio(any);
  const [hot, setHot] = useState<string | null>(null);
  if (!any) return null;

  const slices = summary.data === undefined ? null : walletSlices(walletCards(summary.data, live.data));
  const total = slices?.reduce((s, w) => s + (w.value > 0 ? w.value : 0), 0) ?? 0;
  const pieces = arcs((slices ?? []).map((s) => (s.value > 0 ? s.value : 0)));
  const several = pieces.filter((p) => p.end > p.start).length > 1;
  const hotSlice = slices?.find((s) => s.id === hot);

  return (
    <section
      aria-label="Wallets"
      className="flex min-w-0 flex-col rounded-xl bg-white px-4 pt-5 pb-[14px] sm:px-6"
    >
      <RailHead title="Wallets" meta={total > 0 ? usd(total) : undefined} />
      <div className="mt-[25px]">
        {slices === null ? (
          <Skeleton className="h-[208px] w-full" />
        ) : total === 0 ? (
          <div className="grid min-h-[200px] place-items-center rounded-lg bg-ds-panel px-6 py-8 text-center">
            <p className="text-[14px] leading-none font-medium text-ds-ink">Nothing held yet</p>
          </div>
        ) : (
          <>
            <div className="relative mx-auto size-[208px]">
              <svg
                viewBox={`0 0 ${SIZE} ${SIZE}`}
                className="block size-full"
                role="img"
                aria-label={`By wallet: ${slices.map((s) => `${s.name} ${sharePct(s.share)}`).join(", ")}`}
                onPointerLeave={() => setHot(null)}
              >
                {pieces.map((arc, i) => {
                  const s = slices[i];
                  const d = ringPath(arc, GEOMETRY);
                  if (s === undefined || d === "") return null;
                  const dim = hot !== null && hot !== s.id;
                  return (
                    <path
                      key={s.id}
                      d={d}
                      fill={seriesColor(s.series)}
                      fillRule="evenodd"
                      stroke="white"
                      strokeWidth={several ? 2 : 0}
                      opacity={dim ? 0.3 : 1}
                      style={{ transition: dim ? "opacity 300ms ease" : "opacity 0ms" }}
                      onPointerEnter={() => setHot(s.id)}
                    />
                  );
                })}
              </svg>
              <div className="pointer-events-none absolute inset-0 grid place-items-center text-center">
                {hotSlice === undefined ? (
                  <p className="text-[14px] leading-none text-ds-muted">{slices.length} wallets</p>
                ) : (
                  <div className="min-w-0 px-8">
                    <p className="text-[18px] leading-none font-medium text-ds-ink">{usd(hotSlice.value)}</p>
                    <p className="mt-[6px] truncate text-[12px] leading-none text-ds-muted">
                      {hotSlice.name} · {sharePct(hotSlice.share)}
                    </p>
                  </div>
                )}
              </div>
            </div>

            <ul className="mt-[15px]" onPointerLeave={() => setHot(null)}>
              {slices.map((s) => {
                const move = moveOf(s);
                const dim = hot !== null && hot !== s.id;
                return (
                  <li
                    key={s.id}
                    onPointerEnter={() => setHot(s.id)}
                    className="grid h-9 grid-cols-[62.4%_minmax(0,1fr)_auto] items-center text-[14px] leading-none"
                    style={{
                      opacity: dim ? 0.45 : 1,
                      transition: dim ? "opacity 300ms ease" : "opacity 0ms",
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ background: seriesColor(s.series) }}
                        aria-hidden
                      />
                      <span className="truncate text-ds-muted">{s.name}</span>
                    </span>
                    <span className="font-medium text-ds-ink">{sharePct(s.share)}</span>
                    <span className="flex items-center justify-end gap-1.5 font-medium text-ds-ink">
                      {move !== null && <Move up={move >= 0} />}
                      {move === null ? usd(s.value, 0) : usd(Math.abs(move))}
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </section>
  );
};
