/**
 * Token statistics (PAR-295) from the daemon's `token_stats`: today and
 * lifetime totals with estimated cost, breakdowns by model, provider and
 * source, and a daily heatmap of the last 26 weeks.
 */
import { useEffect, useState } from "preact/hooks";
import type { TokenStatsSnapshot } from "../../../daemon/types";
import { formatTokens as formatSmall } from "../../format";
import { useApp } from "../../context";
import { openSheet } from "../../overlay/overlay";
import { providerDisplayName } from "../../../state/ops/usage-view";
import { formatModelDisplayName } from "../../../daemon/protocol/model-display";
import { KV, SectionTitle } from "../common";

type Totals = { totalTokens: number; inputTokens: number; outputTokens: number; requests: number; estimatedInputCostUsd: number; estimatedOutputCostUsd: number };
type Tab = "models" | "providers" | "sources";
const WEEKS = 26;
const DAY_MS = 86_400_000;

/** formatTokens with billions ("59.1B"). */
function formatTokens(n: number): string {
  return n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e11 ? 0 : 1)}B` : formatSmall(n);
}

function usd(n: number): string {
  return n >= 100 ? `$${n.toFixed(0)}` : n >= 1 ? `$${n.toFixed(2)}` : n > 0 ? `$${n.toFixed(3)}` : "$0";
}

function totalsLine(t: Totals): string {
  return `${formatTokens(t.totalTokens)} tokens · ${formatTokens(t.inputTokens)} in · ${formatTokens(t.outputTokens)} out · ${t.requests.toLocaleString("en-US")} requests`;
}

function localDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Day cells for the heatmap: columns are weeks (oldest first), rows Sunday–Saturday. */
export function heatmapCells(stats: TokenStatsSnapshot, now = Date.now()): { day: string; tokens: number; level: number }[][] {
  const byDay = new Map(stats.days.map((d) => [d.day, d.totalTokens]));
  const today = new Date(now);
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const start = end - (WEEKS * 7 - 1) * DAY_MS - today.getDay() * DAY_MS;
  const values = [...byDay.values()].filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p: number) => values[Math.min(values.length - 1, Math.floor(p * values.length))] ?? 0;
  const cuts = [q(0.25), q(0.5), q(0.75)];
  const weeks: { day: string; tokens: number; level: number }[][] = [];
  for (let t = start; t <= end + 6 * DAY_MS; t += 7 * DAY_MS) {
    const col: { day: string; tokens: number; level: number }[] = [];
    for (let i = 0; i < 7; i++) {
      const ts = t + i * DAY_MS;
      const day = localDay(ts + 12 * 3_600_000);
      const tokens = ts > end ? -1 : byDay.get(day) ?? 0;
      col.push({ day, tokens, level: tokens <= 0 ? 0 : tokens <= cuts[0]! ? 1 : tokens <= cuts[1]! ? 2 : tokens <= cuts[2]! ? 3 : 4 });
    }
    weeks.push(col);
  }
  return weeks;
}

function TokensView() {
  const app = useApp();
  const stats = app.daemon.tokenStats.value;
  const [tab, setTab] = useState<Tab>("models");
  const [picked, setPicked] = useState<{ day: string; tokens: number } | null>(null);
  // token-stats-on-demand: the (hundreds of KB) snapshot is fetched only for this screen.
  const ready = app.client.status.value === "ready";
  useEffect(() => { if (ready) app.requestTokenStats(); }, [ready]);
  if (!stats) return <div class="ops-empty">{ready ? "Loading token statistics…" : "Connect to load token statistics."}</div>;
  const life = stats.lifetime;
  const source: Record<string, Totals | undefined> = tab === "models" ? life.byModel : tab === "providers" ? life.byProvider : life.bySource;
  const rows = Object.entries(source)
    .filter((e): e is [string, Totals] => !!e[1])
    .sort((a, b) => b[1].totalTokens - a[1].totalTokens);
  const label = (k: string) => (tab === "models" ? formatModelDisplayName(k) : tab === "providers" ? providerDisplayName(k) : k.replace(/_/g, " "));
  const weeks = heatmapCells(stats);
  const byDay = new Map(weeks.flat().map((c) => [c.day, c]));
  const pick = (e: PointerEvent) => {
    const day = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.dataset.day;
    const c = day ? byDay.get(day) : undefined;
    if (c && c.tokens >= 0 && c.day !== picked?.day) { setPicked(c); app.haptic("selection"); }
  };
  return (
    <div class="ops-sheet">
      <div class="ops-scroll ops-pad">
        <SectionTitle>Today</SectionTitle>
        <KV k="Tokens" v={totalsLine(stats.today)} />
        <KV k="Est. cost" v={usd(stats.today.estimatedInputCostUsd + stats.today.estimatedOutputCostUsd)} />
        <SectionTitle>Lifetime</SectionTitle>
        <KV k="Tokens" v={totalsLine(life)} />
        <KV k="Est. cost" v={`${usd(life.estimatedInputCostUsd + life.estimatedOutputCostUsd)} (${usd(life.estimatedInputCostUsd)} in · ${usd(life.estimatedOutputCostUsd)} out)`} />
        <KV k="Active days" v={String(stats.days.length)} />

        <SectionTitle right={<span class="meta">{picked ? `${picked.day} · ${formatTokens(picked.tokens)}` : "last 26 weeks"}</span>}>Daily</SectionTitle>
        {/* One touch surface (cells are far below 44pt): tap or drag across it to read a day. */}
        <div class="tok-heat" role="img" aria-label="Daily token heatmap, last 26 weeks. Tap or drag to read a day." onPointerDown={pick} onPointerMove={(e) => { if (e.buttons || e.pointerType === "touch") pick(e); }}>
          {weeks.map((col, i) => (
            <div key={i} class="tok-col">
              {col.map((c) => <span key={c.day} data-day={c.day} class={`tok-cell l${c.level}${c.tokens < 0 ? " future" : ""}${picked?.day === c.day ? " picked" : ""}`} />)}
            </div>
          ))}
        </div>

        <div class="ops-section-title">
          <span class="seg">
            {(["models", "providers", "sources"] as Tab[]).map((t) => <button key={t} class={tab === t ? "on" : ""} onClick={() => setTab(t)}>{t[0]!.toUpperCase() + t.slice(1)}</button>)}
          </span>
        </div>
        {rows.map(([k, t]) => (
          <div key={k} class="tok-row">
            <span class="tok-name">{label(k)}</span>
            <span class="tok-num">{formatTokens(t.totalTokens)}</span>
            <span class="tok-num meta">{usd(t.estimatedInputCostUsd + t.estimatedOutputCostUsd)}</span>
          </div>
        ))}
        {stats.updatedAt && <div class="meta acct-updated">Recorded by the daemon · updated {new Date(stats.updatedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</div>}
      </div>
    </div>
  );
}

export function openTokens(): void {
  openSheet(() => <TokensView />, { title: "Token statistics", tall: true });
}
