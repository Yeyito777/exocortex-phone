/** Usage limits (PAR-285/286) and the compact usage chip (PAR-287). */
import { accountsLikelyAvailable } from "../../../state/ops/accounts-view";
import { compactUsage, providerUsageView, type ProviderUsageView, type UsageWindowView } from "../../../state/ops/usage-view";
import { useApp } from "../../context";
import { openSheet } from "../../overlay/overlay";
import { openAccounts } from "../accounts/Accounts";
import { Bar, NavRow, toneVar, useTicker } from "../common";

function WindowRow({ w }: { w: UsageWindowView }) {
  const color = toneVar(w.tone);
  return (
    <div class="usage-window" aria-label={`${w.title}: ${w.label}. ${w.reset}`}>
      <div class="usage-window-head">
        <span>{w.title}</span>
        <span class="usage-pct" style={{ color }}>{w.label}</span>
      </div>
      <Bar fraction={w.fraction} color={color} />
      <div class="meta usage-reset">{w.reset}</div>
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

/** Every provider's windows, refreshed every 60 s. */
export function UsageLimits({ withAccounts = true }: { withAccounts?: boolean }) {
  const app = useApp();
  const now = useTicker(60_000);
  const entries = [...app.ops.usage.byProvider.value.entries()].filter(([, e]) => e.usage).sort(([a], [b]) => (a < b ? -1 : 1));
  const connected = app.client.status.value === "ready";
  const cached = app.ops.accounts.snapshot.value;
  const showAccounts = withAccounts && accountsLikelyAvailable(app.ops.usage.get("anthropic"), cached);
  return (
    <div class="usage-list">
      {!entries.length && <div class="ops-empty-row meta">{connected ? "Waiting for provider usage…" : "Connect to load usage"}</div>}
      {entries.map(([provider, e]) => <ProviderCard key={provider} v={providerUsageView(provider, e.usage, e.receivedAt, connected, now)} />)}
      {showAccounts && <NavRow label="Accounts" detail="Sign-in, limits and conversations per account" onClick={() => openAccounts(app)} />}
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
  useTicker(60_000);
  const c = compactUsage(app.ops.usage.get(provider));
  if (!c) return null;
  const color = toneVar(c.tone);
  const open = () => {
    app.haptic("selection");
    if (accountsLikelyAvailable(app.ops.usage.get("anthropic"), app.ops.accounts.snapshot.peek())) openAccounts(app);
    else openUsage();
  };
  const label = `Usage: 5-hour ${c.fiveHour == null ? "unknown" : `${Math.round(c.fiveHour)}% left`}, weekly ${c.weekly == null ? "unknown" : `${Math.round(c.weekly)}% left`}`;
  return (
    <button class="usage-chip" onClick={open} aria-label={label}>
      <span class="usage-chip-bars">
        <Bar fraction={c.fiveHour ?? 0} color={color} height={3} />
        <Bar fraction={c.weekly ?? 0} color={color} height={3} />
      </span>
    </button>
  );
}
