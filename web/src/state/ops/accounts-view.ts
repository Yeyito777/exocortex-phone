/**
 * Accounts screen view model: the rows, tags and notes of tui/src/accountsscreen.ts
 * as plain data (no rendering), so the phone shows exactly what the TUI shows.
 */
import type { AccountsSnapshot, ClaudeAccountInfo, ClaudeAccountsInfo, UsageData, UsageWindow } from "../../daemon/types";
import { formatAccountDuration } from "./time";

export type Tone = "accent" | "text" | "muted" | "success" | "warning" | "error" | "command";

export interface Segment { tone: Tone; text: string }

export interface UsageCell {
  /** Utilization 0–100 (a window past its reset has started over: 0). */
  pct: number;
  /** Time to reset, "" when unknown or past. */
  reset: string;
  /** The account has no such limit: a crossed-out bar, "n/a" for the percent. */
  notApplicable?: boolean;
}

export interface AccountRow {
  key: string;
  dot: Tone;
  name: string;
  /** Drawn bold accent: the account this conversation runs on (OpenAI: the current login). */
  current: boolean;
  tag?: Segment;
  windows?: [UsageCell | null, UsageCell | null];
  /** A state that replaces the usage cells: "blocked …", "signed out". */
  note?: Segment[];
  /** Conversations on this account (running or warm), for the detail view. */
  conversations?: ClaudeAccountInfo["conversations"];
  detail?: { email: string | null; plan: string | null; configDir: string; activeTurns: number; usageUpdatedAt: number | null };
}

export interface AccountsSection {
  label: "Claude" | "OpenAI";
  columns: boolean;
  /** "the remote daemon's login (/proxy)" line. */
  proxiedLine?: string;
  rows: AccountRow[];
}

export interface AccountsView {
  loading: boolean;
  sections: AccountsSection[];
  notes: Segment[][];
}

export const ACCOUNTS_UNAVAILABLE_HINT = [
  "The Accounts screen needs more than one account.",
  "Add a Claude account with /account claude add <name> and sign it in with the command it prints,",
  "or another OpenAI account with /login openai add.",
].join("\n");

export const ACCOUNTS_PROXIED_HINT = [
  "Claude goes through /proxy, and the remote's Claude accounts are not available:",
  "its link is not up yet, or its Exocortex is older and only lends its main account (update it there).",
].join("\n");

/** `j****@domain` (tui/src/privacy.ts). */
export function censorEmail(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const trimmed = value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return "******";
  const at = trimmed.indexOf("@");
  const local = trimmed.slice(0, at);
  return `${local[0] ?? "*"}${"*".repeat(Math.max(1, local.length - 1))}@${trimmed.slice(at + 1)}`;
}

export function maybeCensorEmail(value: string | null | undefined, hidden: boolean): string | null {
  if (!value?.trim()) return null;
  return hidden ? censorEmail(value) : value.trim();
}

/** A window past its reset time has started over. */
export function windowPercent(window: UsageWindow | null | undefined, now: number): number | null {
  if (!window) return null;
  if (window.resetsAt !== null && window.resetsAt <= now) return 0;
  return Math.round(window.utilization);
}

function usageCell(window: UsageWindow | null | undefined, now: number): UsageCell | null {
  const pct = windowPercent(window, now);
  if (pct === null || !window) return null;
  return { pct, reset: window.resetsAt !== null && window.resetsAt > now ? formatAccountDuration(window.resetsAt - now) : "" };
}

function usageCells(usage: UsageData | null | undefined, now: number): [UsageCell | null, UsageCell | null] | undefined {
  const fiveHour = usage?.noFiveHourLimit ? { pct: 0, reset: "", notApplicable: true } : usageCell(usage?.fiveHour, now);
  const cells: [UsageCell | null, UsageCell | null] = [fiveHour, usageCell(usage?.sevenDay, now)];
  return cells[0] || cells[1] ? cells : undefined;
}

/** The window an account is too close to for new work, by the routing floors. */
export function nearLimit(account: ClaudeAccountInfo, claude: ClaudeAccountsInfo, now: number): "weekly" | "5-hour" | null {
  const weekly = windowPercent(account.usage?.sevenDay, now);
  if (weekly !== null && 100 - weekly < claude.routing.weeklyFloor) return "weekly";
  const fiveHour = windowPercent(account.usage?.fiveHour, now);
  if (fiveHour !== null && 100 - fiveHour < claude.routing.fiveHourFloor) return "5-hour";
  return null;
}

export function claudeRow(account: ClaudeAccountInfo, claude: ClaudeAccountsInfo, now: number): AccountRow {
  const current = claude.currentConversation?.account === account.id;
  const tags: string[] = [];
  let tagTone: Tone = "muted";
  let dot: Tone = "success";
  let note: Segment[] | undefined;
  switch (account.state) {
    case "ready": break;
    case "limited":
      dot = tagTone = "warning";
      tags.push(account.limitedUntil && account.limitedUntil > now ? `limited ${formatAccountDuration(account.limitedUntil - now)}` : "limited");
      break;
    case "blocked": {
      dot = "error";
      const retry = account.blockedUntil && account.blockedUntil > now ? ` · retry in ${formatAccountDuration(account.blockedUntil - now)}` : "";
      note = [{ tone: "error", text: "blocked" }, { tone: "muted", text: `${account.stateDetail ? `: ${account.stateDetail}` : ""}${retry}` }];
      break;
    }
    case "signed_out":
      dot = "error";
      note = [{ tone: "error", text: "signed out" }];
      break;
    case "not_subscription":
      dot = "warning";
      note = [{ tone: "warning", text: "not a subscription" }, { tone: "muted", text: account.stateDetail ? ` (${account.stateDetail})` : "" }];
      break;
    case "unchecked":
      dot = "muted";
      note = [{ tone: "muted", text: "checking…" }];
      break;
  }
  if (claude.nextNewWork?.account === account.id) tags.push("new work");
  const windows = note ? undefined : usageCells(account.usage, now);
  return {
    key: `claude:${account.id}`,
    dot,
    name: account.id,
    current,
    ...(tags.length ? { tag: { tone: tagTone, text: tags.join(" · ") } } : {}),
    ...(windows ? { windows } : {}),
    ...(note ? { note } : {}),
    conversations: account.conversations,
    detail: { email: account.email, plan: account.plan, configDir: account.configDir, activeTurns: account.activeTurns, usageUpdatedAt: account.usageUpdatedAt },
  };
}

/** Why new work skips a usable account, or that none can take it; null when the "new work" tag says it all. */
export function routingNote(claude: ClaudeAccountsInfo, now: number): Segment[] | null {
  const next = claude.nextNewWork;
  if (!next) return claude.accounts.length > 0 ? [{ tone: "warning", text: "no account can take new work" }] : null;
  const chosen = claude.accounts.find((a) => a.id === next.account);
  if (chosen && nearLimit(chosen, claude, now)) return [{ tone: "muted", text: `every account is near a limit → new work goes to ${next.account}` }];
  const skipped = claude.accounts.filter((a) => a.id !== next.account && a.state === "ready" && nearLimit(a, claude, now));
  if (!skipped.length) return null;
  const why = skipped.length === 1
    ? `${skipped[0]!.id} is near its ${nearLimit(skipped[0]!, claude, now)} limit`
    : `${skipped.map((a) => a.id).join(", ")} are near their limits`;
  return [{ tone: "muted", text: `${why} → new work goes to ${next.account}` }];
}

const MAX_PROXY_REASON = 48;

/** While the accounts are the /proxy remote's: a link problem first, else the routing note marked with the remote, else whose accounts these are. */
export function proxyNote(remote: NonNullable<ClaudeAccountsInfo["remote"]>, routing: Segment[] | null): Segment[] {
  const problem = remote.state === "connecting" ? "connecting…" : remote.state === "disconnected" ? "down" : remote.message ? "cannot serve Claude" : null;
  if (problem) {
    const reason = remote.message && remote.message.length > MAX_PROXY_REASON ? `${remote.message.slice(0, MAX_PROXY_REASON - 1)}…` : remote.message;
    return [{ tone: remote.state === "connecting" ? "muted" : "error", text: `/proxy ${remote.alias} ${problem}` }, { tone: "muted", text: reason ? `: ${reason}` : "" }];
  }
  if (routing) return [{ tone: "muted", text: `on ${remote.alias}: ` }, ...routing];
  return [{ tone: "muted", text: `accounts on ${remote.alias} (/proxy)` }];
}

/** Everything the screen shows (accountsScreenLines). */
export function accountsView(snapshot: AccountsSnapshot | null, openaiUsage: UsageData | null | undefined, hideSensitive: boolean, now = Date.now()): AccountsView {
  if (!snapshot) return { loading: true, sections: [], notes: [] };
  const { claude, openai } = snapshot;
  const claudeTable = !claude.proxied && claude.accounts.length > 0;
  const sections: AccountsSection[] = [];
  const notes: Segment[][] = [];
  if (claude.proxied) {
    sections.push({ label: "Claude", columns: false, proxiedLine: "the remote daemon's login (/proxy)", rows: [] });
  } else if (claudeTable) {
    const rows: AccountRow[] = [];
    for (const account of claude.accounts) {
      rows.push(claudeRow(account, claude, now));
      if (account.loginCommand) notes.push([{ tone: "muted", text: `sign in ${account.id}${claude.remote ? ` on ${claude.remote.alias}` : ""}: ` }, { tone: "command", text: account.loginCommand }]);
    }
    sections.push({ label: "Claude", columns: true, rows });
    const routing = claude.remote ? proxyNote(claude.remote, routingNote(claude, now)) : routingNote(claude, now);
    if (routing) notes.unshift(routing);
  }
  if (openai.accounts.length > 0) {
    const rows: AccountRow[] = openai.accounts.map((account) => {
      const windows = account.current ? usageCells(openaiUsage ?? null, now) : undefined;
      return {
        key: `openai:${account.index}`,
        dot: account.current ? "success" : "muted",
        name: maybeCensorEmail(account.email, hideSensitive) ?? account.displayName ?? `account ${account.index}`,
        current: account.current,
        ...(windows ? { windows } : {}),
      };
    });
    sections.push({ label: "OpenAI", columns: !claudeTable, ...(openai.proxied ? { proxiedLine: "the remote daemon's login (/proxy)" } : {}), rows });
  }
  return { loading: false, sections, notes };
}

/** Whether the screen would open without asking (accountsScreenAvailable, phone subset). */
export function accountsLikelyAvailable(anthropicUsage: UsageData | null | undefined, cached: AccountsSnapshot | null): boolean {
  return (anthropicUsage?.capacity ?? 0) > 100 || !!cached?.enabled;
}
