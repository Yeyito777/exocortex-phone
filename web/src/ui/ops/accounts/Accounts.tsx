/** Accounts screen (PAR-288–291, 294): a tall sheet watching `accounts` while open. */
import { useEffect } from "preact/hooks";
import type { App } from "../../../state/app";
import { ACCOUNTS_PROXIED_HINT, ACCOUNTS_UNAVAILABLE_HINT, accountsLikelyAvailable, accountsView, maybeCensorEmail, type AccountRow, type UsageCell } from "../../../state/ops/accounts-view";
import { useApp } from "../../context";
import { openActionSheet, openSheet } from "../../overlay/overlay";
import { Bar, Segments, showNotice, toneVar } from "../common";
import { formatAgo, useMinuteTick } from "../../time";

function Cell({ cell }: { cell: UsageCell | null }) {
  if (!cell) return <span class="acct-cell" />;
  if (cell.notApplicable) {
    return (
      <span class="acct-cell" aria-label="5-hour limit not applicable">
        <Bar fraction={0} color="var(--muted)" crossed={100} />
        <span class="acct-cell-nums"><span class="meta">n/a</span></span>
      </span>
    );
  }
  return (
    <span class="acct-cell" aria-label={`${cell.pct}% used${cell.reset ? `, resets in ${cell.reset}` : ""}`}>
      <Bar fraction={cell.pct} color="var(--accent)" />
      <span class="acct-cell-nums"><span class="acct-pct">{cell.pct}%</span>{cell.reset && <span class="meta">{cell.reset}</span>}</span>
    </span>
  );
}

function Row({ row, onOpen }: { row: AccountRow; onOpen(): void }) {
  return (
    <button class={`acct-row${row.current ? " current" : ""}`} onClick={onOpen}>
      <span class="acct-dot" style={{ background: toneVar(row.dot) }} />
      <span class="acct-name">
        <span class="acct-id">{row.name}</span>
        {row.tag && <span class="acct-tag" style={{ color: toneVar(row.tag.tone) }}>{row.tag.text}</span>}
      </span>
      {row.note ? <span class="acct-note"><Segments parts={row.note} /></span> : row.windows ? <><Cell cell={row.windows[0]} /><Cell cell={row.windows[1]} /></> : <span class="acct-note" />}
    </button>
  );
}

function rowDetail(app: App, row: AccountRow, close?: () => void): void {
  const hide = app.settings.value.value.hideSensitiveInfo;
  const d = row.detail;
  const lines = d
    ? [
        maybeCensorEmail(d.email, hide) ?? "no email",
        d.plan ? `plan ${d.plan}` : null,
        d.configDir,
        `${d.activeTurns} running turn${d.activeTurns === 1 ? "" : "s"}`,
        d.usageUpdatedAt ? `usage reported ${formatAgo(d.usageUpdatedAt)}` : null,
      ].filter(Boolean).join(" · ")
    : undefined;
  const convs = row.conversations ?? [];
  openActionSheet({
    title: row.name,
    ...(lines ? { message: lines } : {}),
    actions: convs.slice(0, 8).map((c) => {
      const title = app.sidebar.conversations.value.get(c.convId)?.title?.trim() || c.convId;
      return {
        label: c.remote ? `${title} (remote)` : title,
        detail: `${c.running ? "running" : c.warm ? "warm cache" : "idle"} · last used ${formatAgo(c.lastUsedAt)}`,
        disabled: !!c.remote,
        run: () => { close?.(); app.openConversation(c.convId); },
      };
    }),
  });
}

export function AccountsView({ close }: { close?: () => void }) {
  const app = useApp();
  const now = useMinuteTick();
  const store = app.ops.accounts;
  const view = accountsView(store.snapshot.value, app.ops.usage.get("openai"), app.settings.value.value.hideSensitiveInfo, now);
  const err = store.error.value;
  return (
    <div class="ops-sheet">
      <div class="ops-scroll ops-pad">
        {view.loading && !err && <div class="ops-empty"><span class="spinner" /> Loading accounts…</div>}
        {err && <div class="ops-empty error-text">{err}</div>}
        {view.sections.map((s) => (
          <section key={s.label} class="acct-section">
            <div class="acct-head">
              <span class="eyebrow acct-head-label">{s.label}</span>
              {s.columns && <><span class="eyebrow acct-col">5-Hour</span><span class="eyebrow acct-col">Weekly</span></>}
            </div>
            {s.proxiedLine && <div class="meta acct-proxied">{s.proxiedLine}</div>}
            {s.rows.map((r) => <Row key={r.key} row={r} onOpen={() => rowDetail(app, r, close)} />)}
          </section>
        ))}
        {view.notes.length > 0 && (
          <div class="acct-notes selectable">
            {view.notes.map((n, i) => <div key={i} class="acct-note-line"><Segments parts={n} /></div>)}
          </div>
        )}
        {store.snapshot.value && <div class="meta acct-updated">Updated {formatAgo(store.snapshot.value.generatedAt, now)} · live while open</div>}
      </div>
    </div>
  );
}

function AccountsSheet({ convId, close }: { convId: string | null; close(): void }) {
  const app = useApp();
  useEffect(() => {
    app.ops.accounts.show(convId, (hint) => { close(); showNotice(app, hint, { title: "Accounts" }); });
    return () => app.ops.accounts.hide();
  }, []);
  return <AccountsView close={close} />;
}

/**
 * Opens at once with the last snapshot (or "Loading accounts…") when several
 * accounts are known, and watches until closed. Otherwise asks first, so a
 * single-account setup gets the hint without a loading card flashing.
 */
export function openAccounts(app: App): void {
  if (app.ops.accounts.open.peek()) return;
  const convId = app.ui.openConvId.peek();
  const show = () => openSheet((close) => <AccountsSheet convId={convId} close={close} />, { title: "Accounts", tall: true, onClose: () => app.ops.accounts.hide() });
  if (accountsLikelyAvailable(app.ops.usage.get("anthropic"), app.ops.accounts.snapshot.peek())) { show(); return; }
  void app.ops.accounts.probe(convId).then((snap) => {
    if (snap.enabled) show();
    else showNotice(app, snap.claude.proxied ? ACCOUNTS_PROXIED_HINT : ACCOUNTS_UNAVAILABLE_HINT, { title: "Accounts" });
  }, (err: unknown) => app.ui.toast(`Accounts: ${err instanceof Error ? err.message : String(err)}`, "error"));
}
