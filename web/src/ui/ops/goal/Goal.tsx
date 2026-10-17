/** Goal display and actions (PAR-297/298): objective, status, turns, active time vs limit, reason; set/pause/resume/complete/clear. */
import { useState } from "preact/hooks";
import type { ConversationGoal, GoalAction } from "../../../daemon/types";
import type { App } from "../../../state/app";
import { formatGoalDuration, goalActiveMs, parseGoalDuration } from "../../../state/ops/time";
import { useApp } from "../../context";
import { confirmAction, openSheet } from "../../overlay/overlay";
import { KV, useRepaintIn } from "../common";

export function goalSummaryLine(goal: ConversationGoal, now = Date.now()): string {
  const used = formatGoalDuration(goalActiveMs(goal, now));
  return [
    `${goal.status === "active" ? "◆" : "◇"} ${goal.status}`,
    `${goal.turns} turn${goal.turns === 1 ? "" : "s"}`,
    goal.maxTimeMs ? `${used} of ${formatGoalDuration(goal.maxTimeMs)}` : `${used} active`,
  ].join(" · ");
}

function GoalView({ convId, close }: { convId: string; close(): void }) {
  const app = useApp();
  const summary = app.sidebar.conversations.value.get(convId);
  const goal = app.transcripts.peek(convId)?.state.value?.goal ?? summary?.goal ?? null;
  const [objective, setObjective] = useState("");
  const [maxTime, setMaxTime] = useState("");
  const [busy, setBusy] = useState<GoalAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  useRepaintIn(goal?.status === "active" ? 1000 : null);
  const msg = app.ops.goalMessage.value;

  const run = async (action: GoalAction, obj?: string, ms?: number) => {
    setBusy(action);
    setError(null);
    try {
      await app.ops.setGoal(convId, action, obj, ms);
      if (action === "set") { setObjective(""); setMaxTime(""); }
      if (action === "clear") close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  const submit = () => {
    const obj = objective.trim();
    if (!obj) { setError("Describe the objective."); return; }
    if (/^--max-turns(?:[\s=]|$)/.test(obj)) { setError("--max-turns was removed. Use a max time instead."); return; }
    let ms: number | undefined;
    if (maxTime.trim()) {
      const parsed = parseGoalDuration(maxTime.replace(/\s+/g, ""));
      if (parsed == null) { setError("Max time looks like 9h2m1s, 8h3m, 1h, 5m or 2d."); return; }
      ms = parsed;
    }
    void run("set", obj, ms);
  };
  const color = "var(--goal)";
  return (
    <div class="ops-sheet">
      <div class="ops-scroll ops-pad">
        {goal ? (
          <div class="goal-card" style={{ borderLeftColor: color }}>
            <div class="goal-objective selectable">{goal.objective}</div>
            <div class="goal-status" style={{ color }}>{goalSummaryLine(goal)}</div>
            {goal.reason && <KV k="Reason" v={goal.reason} />}
            {goal.maxTimeMs != null && <KV k="Time left" v={formatGoalDuration(Math.max(0, goal.maxTimeMs - goalActiveMs(goal)))} />}
            <KV k="Set" v={new Date(goal.createdAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} />
            {msg && msg.convId === convId && <div class="meta goal-msg">{msg.text}</div>}
            <div class="goal-actions">
              {goal.status === "active" && <button class="ops-chip-btn" disabled={!!busy} onClick={() => void run("pause")}>{busy === "pause" ? "Pausing…" : "Pause"}</button>}
              {(goal.status === "paused" || goal.status === "blocked") && <button class="ops-chip-btn" disabled={!!busy} onClick={() => void run("resume")}>{busy === "resume" ? "Resuming…" : "Resume"}</button>}
              {goal.status !== "complete" && <button class="ops-chip-btn" disabled={!!busy} onClick={() => void run("complete")}>{busy === "complete" ? "Completing…" : "Complete"}</button>}
              <button class="ops-chip-btn danger" disabled={!!busy} onClick={() => confirmAction({ title: "Clear this goal?", message: goal.objective, confirm: "Clear goal", run: () => void run("clear") })}>Clear</button>
            </div>
          </div>
        ) : (
          <div class="ops-empty">No goal. A goal keeps the conversation working on its own until the objective is met, paused or out of time.</div>
        )}
        <div class="ops-section-title"><span class="eyebrow">{goal ? "Replace with a new goal" : "Set a goal"}</span></div>
        <textarea class="ops-input ops-textarea" rows={3} placeholder="Objective" value={objective} onInput={(e) => setObjective((e.target as HTMLTextAreaElement).value)} />
        <div class="goal-form-row">
          <input class="ops-input" placeholder="Max time, e.g. 2h30m" aria-label="Max active time (optional)" value={maxTime} autocapitalize="off" autocorrect="off" onInput={(e) => setMaxTime((e.target as HTMLInputElement).value)} />
          <button class="ops-primary" disabled={!!busy || !objective.trim()} onClick={submit}>{busy === "set" ? "Setting…" : "Set goal"}</button>
        </div>
        {error && <div class="meta error-text ops-error">{error}</div>}
      </div>
    </div>
  );
}

export function openGoal(app: App, convId: string): void {
  openSheet((close) => <GoalView convId={convId} close={close} />, { title: "Goal", tall: true });
}
