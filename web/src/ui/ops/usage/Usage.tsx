/** Usage limits (PAR-285/286) and the compact usage chip (PAR-287). */
import { accountsLikelyAvailable } from "../../../state/ops/accounts-view";
import { compactFiveHourText, compactUsage, providerUsageView, type ProviderUsageView, type UsageWindowView } from "../../../state/ops/usage-view";
import { useApp } from "../../context";
import { closeOverlay, openSheet } from "../../overlay/overlay";
import { formatTokens } from "../../format";
import { openAccounts, openTokens } from "../open";
import { Bar, NavRow, toneVar } from "../common";
import { useMinuteTick } from "../../time";

function WindowRow({ w }: { w: UsageWindowView }) {
  const notApplicable = w.crossed === 100;
  const color = notApplicable ? "var(--muted)" : toneVar(w.tone);
  const meta = [w.reset, w.scope].filter(Boolean).join(" · ");
  return (
    <div class="usage-window" aria-label={[`${w.title}: ${w.label}${w.scope ? ` on ${w.scope}` : ""}`, w.reset].filter(Boolean).join(". ")}>
      <div class="usage-window-head">
        <span>{w.title}</span>
        <span class="usage-pct" style={{ color }}>{w.label}</span>
      </div>
      <Bar fraction={w.fraction} color={color} crossed={w.crossed} height={w.crossed > 0 ? 6 : 3} />
      {meta && <div class="meta usage-reset">{meta}</div>}
    </div>
  );
}

function ProviderCard({ v }: { v: ProviderUsageView }) {
  return (
    <div class="usage-provider" data-provider={v.provider}>
      <div class="usage-provider-head">
        <span class="eyebrow usage-provider-name">{v.name}</span>
        {v.capacity !== 100 && <span class="meta">{v.capacity / 100} accounts</span>}
        <span class="usage-spacer" />
        {v.badge && <span class={`eyebrow usage-badge${v.badge.startsWith("OFFLINE") ? " offline" : ""}`}>{v.badge}</span>}
      </div>
      {v.empty && <div class="meta">Usage unavailable from this provider</div>}
      {v.windows.map((w) => <WindowRow key={w.title} w={w} />)}
      {v.resets && (
        <>
          <div class="usage-credits"><span>Available resets</span><span class="usage-pct">{v.resets.available}</span></div>
          {v.resets.nextExpires && <div class="meta">Next credit expires {v.resets.nextExpires}</div>}
        </>
      )}
    </div>
  );
}

/** Conversations whose turn waits for provider capacity or the network (providerWaiting). */
function CapacityWaits() {
  const app = useApp();
  const waiting = [...app.sidebar.conversations.value.values()].filter((c) => c.providerWaiting && c.streaming);
  if (!waiting.length) return null;
  return (
    <div class="usage-waits">
      <div class="eyebrow usage-waits-title">Waiting for capacity · {waiting.length}</div>
      {waiting.slice(0, 6).map((c) => (
        <button key={c.id} class="usage-wait-row" onClick={() => { closeOverlay(); app.openConversation(c.id); }}>
          <span class="usage-wait-dot" />
          <span class="usage-wait-title">{c.title?.trim() && c.title !== "pending" ? c.title : "New chat"}</span>
          <span class="meta">{app.daemon.modelLabel(c.provider, c.model)}</span>
        </button>
      ))}
    </div>
  );
}

/** Every provider's windows, refreshed every 60 s. */
export function UsageLimits({ withAccounts = true }: { withAccounts?: boolean }) {
  const app = useApp();
  const now = useMinuteTick();
  const entries = [...app.ops.usage.byProvider.value.entries()].filter(([, e]) => e.usage).sort(([a], [b]) => (a < b ? -1 : 1));
  const connected = app.client.status.value === "ready";
  const cached = app.ops.accounts.snapshot.value;
  const showAccounts = withAccounts && accountsLikelyAvailable(app.ops.usage.get("anthropic"), cached);
  return (
    <div class="usage-list">
      <CapacityWaits />
      {!entries.length && <div class="ops-empty-row meta">{connected ? "Waiting for provider usage…" : "Connect to load usage"}</div>}
      {entries.map(([provider, e]) => <ProviderCard key={provider} v={providerUsageView(provider, e.usage, e.receivedAt, connected, now)} />)}
      {showAccounts && <NavRow label="Accounts" detail="Sign-in, limits and conversations per account" onClick={() => openAccounts(app)} />}
      <NavRow label="Token statistics" detail={app.daemon.tokenStats.value ? `Today ${formatTokens(app.daemon.tokenStats.value.today.totalTokens)} tokens · daily heatmap, models, cost` : "Daily heatmap, models, cost"} onClick={openTokens} />
    </div>
  );
}

export function openUsage(): void {
  openSheet(() => <div class="ops-pad"><UsageLimits /></div>, { title: "Usage limits" });
}

/**
 * Compact chip: 5-hour and weekly mini bars for one provider. Tapping opens
 * Accounts when several accounts exist, else the usage limits.
 */
export function UsageChip({ provider }: { provider: string }) {
  const app = useApp();
  useMinuteTick();
  const c = compactUsage(app.ops.usage.get(provider));
  if (!c) return null;
  const color = toneVar(c.tone);
  const open = () => {
    if (accountsLikelyAvailable(app.ops.usage.get("anthropic"), app.ops.accounts.snapshot.peek())) openAccounts(app);
    else openUsage();
  };
  const label = `Usage: 5-hour ${compactFiveHourText(c)}${c.fiveHourScope ? ` on ${c.fiveHourScope}` : ""}, weekly ${c.weekly == null ? "unknown" : `${Math.round(c.weekly)}% used`}`;
  const highest = Math.round(Math.max(c.fiveHour ?? 0, c.weekly ?? 0));
  return (
    <button class={`usage-chip tone-${c.tone}`} onClick={open} aria-label={label}>
      <span class="usage-chip-inner">
        <span class="usage-chip-bars">
          <Bar fraction={c.fiveHour ?? 0} color={color} height={3} crossed={c.fiveHourCrossed} />
          <Bar fraction={c.weekly ?? 0} color={color} height={3} />
        </span>
        {c.tone !== "accent" && <span class="usage-chip-pct" style={{ color }}>{highest}%</span>}
      </span>
    </button>
  );
}
