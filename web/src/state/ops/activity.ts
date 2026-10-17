/**
 * Activity panel rows for one conversation (tui/src/activitypanel.ts): the
 * incomplete goal first, then tasks (subagents, Agent/Workflow, Chrono except
 * `wait`, background commands), then subscriptions (`integrations`).
 */
import type { ConversationGoal, ConversationGoalStatus, ConversationSummary, ConversationTaskSummary, ExternalToolStyle, ToolDisplayInfo } from "../../daemon/types";
import { formatTaskCountdown, formatTaskElapsed, msUntilLabelChange } from "./time";

export const EXO_FALLBACK = "#1d9bf0";
export const BASH_FALLBACK = "#d19a66";
export const GOAL_FALLBACK = "#c792ea";
export const CHRONO_FALLBACK = "#4ec9b0";
/** Collapsed panel height in rows (MAX_TASK_PANEL_HEIGHT minus the two border rows). */
export const COLLAPSED_ROWS = 10;

const AGENT_TOOLS = new Set(["Agent", "Workflow"]);

export type ActivityKind = "goal" | "subagent" | "agent" | "chrono" | "bash" | "integration";

export interface ActivityRow {
  key: string;
  kind: ActivityKind;
  /** "◆ Goal", "◆ Exocortex", "◆ Agent", "◷ Chrono", "$ Bash", tool label. */
  label: string;
  color: string;
  title: string;
  /** Countdown, elapsed time, a paused goal's status, or "<delivery> <status>". */
  time: string;
  /** When the time label can next change (ms from now), null when static. */
  nextChangeMs: number | null;
  task?: ConversationTaskSummary;
  goalStatus?: ConversationGoalStatus;
  /** Divider before this row ("Subscriptions"). */
  divider?: string;
}

export function shouldDisplayTask(task: Pick<ConversationTaskSummary, "kind" | "chronoMode">): boolean {
  return task.kind !== "chrono" || task.chronoMode !== "wait";
}

export function isAgentBackgroundTask(task: { kind: string; toolName?: string }): boolean {
  return task.kind === "background" && task.toolName !== undefined && AGENT_TOOLS.has(task.toolName);
}

function backgroundTaskName(toolName: string | undefined): string {
  return !toolName || toolName === "bash" || toolName === "exec_command" ? "Bash" : toolName;
}

function clean(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1F\x7F]/g, "").replace(/\s+/g, " ").trim();
}

function isChronoCountdown(task: ConversationTaskSummary): task is ConversationTaskSummary & { dueAt: number } {
  return task.kind === "chrono" && task.chronoMode !== "wait" && !task.chronoRunning && task.dueAt !== undefined;
}

export interface ActivityInput {
  summary: ConversationSummary | undefined;
  goal: ConversationGoal | null | undefined;
  tools: ReadonlyMap<string, ToolDisplayInfo>;
  styles: readonly ExternalToolStyle[];
}

export function activityRows({ summary, goal, tools, styles }: ActivityInput, now = Date.now()): ActivityRow[] {
  const color = (name: string, fallback: string) => tools.get(name)?.color ?? fallback;
  const rows: ActivityRow[] = [];
  if (goal && goal.status !== "complete") {
    const active = goal.status === "active";
    rows.push({
      key: `goal:${goal.createdAt}`,
      kind: "goal",
      label: `${active ? "◆" : "◇"} Goal`,
      color: color("goal", GOAL_FALLBACK),
      title: clean(goal.reason ? `${goal.objective} — ${goal.reason}` : goal.objective) || "Conversation goal",
      time: active ? formatTaskElapsed(goal.createdAt, now) : goal.status,
      nextChangeMs: active ? msUntilLabelChange(goal.createdAt, now) : null,
      goalStatus: goal.status,
    });
  }
  for (const task of (summary?.tasks ?? []).filter(shouldDisplayTask)) {
    const sub = task.kind === "subagent";
    const agent = isAgentBackgroundTask(task);
    const chrono = task.kind === "chrono";
    const kind: ActivityKind = sub ? "subagent" : agent ? "agent" : chrono ? "chrono" : "bash";
    const countdown = isChronoCountdown(task);
    rows.push({
      key: `task:${task.kind}:${task.id}`,
      kind,
      label: sub ? "◆ Exocortex" : agent ? `◆ ${task.toolName}` : chrono ? "◷ Chrono" : `$ ${backgroundTaskName(task.toolName)}`,
      color: sub || agent ? color("exo", EXO_FALLBACK) : chrono ? color("chrono", CHRONO_FALLBACK) : color("bash", BASH_FALLBACK),
      title: clean(task.title) || (sub || agent ? "Subagent task" : chrono ? "Chrono task" : "Background task"),
      time: countdown ? formatTaskCountdown(task.dueAt, now) : formatTaskElapsed(task.startedAt, now),
      nextChangeMs: countdown ? msUntilLabelChange(task.startedAt, now, task.dueAt) : msUntilLabelChange(task.startedAt, now),
      task,
    });
  }
  const integrations = summary?.integrations ?? [];
  integrations.forEach((integration, i) => {
    const style = styles.find((s) => s.cmd === integration.toolName);
    rows.push({
      key: `sub:${integration.id}`,
      kind: "integration",
      label: clean(style?.label ?? integration.toolName) || "External",
      color: style?.color ?? "var(--tool)",
      title: clean(integration.label) || clean(integration.description ?? "") || clean(integration.sourceId) || "Subscription",
      time: `${integration.delivery} ${integration.status}`,
      nextChangeMs: null,
      ...(i === 0 && rows.length ? { divider: "Subscriptions" } : {}),
    });
  });
  return rows;
}

/** Number shown on the header chip (every row, subscriptions included). */
export function activityCount(input: ActivityInput): number {
  const goal = input.goal && input.goal.status !== "complete" ? 1 : 0;
  return goal + (input.summary?.tasks ?? []).filter(shouldDisplayTask).length + (input.summary?.integrations?.length ?? 0);
}

/** Soonest label change across rows (one timer per panel, PAR-344). */
export function nextRepaintMs(rows: readonly ActivityRow[]): number | null {
  let min: number | null = null;
  for (const r of rows) if (r.nextChangeMs != null && (min == null || r.nextChangeMs < min)) min = r.nextChangeMs;
  return min;
}

/** Goal status line: "◆ active · 3 turns · 12m of 2h · reason". */
export function goalStatusGlyph(status: ConversationGoalStatus): string {
  return status === "active" ? "◆" : "◇";
}
