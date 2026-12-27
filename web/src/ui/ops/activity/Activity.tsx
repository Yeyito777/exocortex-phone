/**
 * Activity panel (PAR-299–302, 309): the open conversation's goal, tasks and
 * subscriptions, as a sheet opened from the header chip. Collapsed it shows
 * at most 10 rows plus "▸ N more"; labels repaint on unit boundaries only.
 */
import { useEffect, useState } from "preact/hooks";
import type { App } from "../../../state/app";
import { activityRows, COLLAPSED_ROWS, nextRepaintMs, type ActivityRow } from "../../../state/ops/activity";
import { chronoShortId, formatChronoResult } from "../../../state/ops/chrono";
import { formatTaskCountdown, formatTaskElapsed } from "../../../state/ops/time";
import { IconMore } from "../../icons";
import { useApp } from "../../context";
import { confirmAction, openActionSheet, openSheet, type SheetAction } from "../../overlay/overlay";
import { openChrono, openGoal } from "../open";
import { useActivityRows } from "./rows";
import { showNotice, useRepaintIn } from "../common";

function childGlyphColor(app: App, row: ActivityRow): string | null {
  if (row.kind !== "subagent" || !row.task) return null;
  const a = app.sidebar.activity.value.get(row.task.id);
  if (!a?.kind) return null;
  return a.kind === "streaming" ? "var(--accent)" : a.kind === "warning" ? "var(--warning)" : "var(--success)";
}

function RowView({ row, onTap, onMore }: { row: ActivityRow; onTap(): void; onMore?: () => void }) {
  const app = useApp();
  const glyph = childGlyphColor(app, row);
  // Background tasks stop through stop_task; a subagent is its own conversation's Stop.
  const stopping = row.task ? app.ops.stopping.value.has(row.task.id) || app.turns.stopping.value.has(row.task.id) : false;
  return (
    <>
      {row.divider && <div class="act-divider eyebrow"><span>{row.divider}</span></div>}
      <div class="act-row-wrap">
        <button class="act-row" onClick={onTap} data-kind={row.kind}>
          <span class="act-label" style={{ color: row.color }}>
            {glyph ? <><span style={{ color: glyph }}>{row.label[0]}</span>{row.label.slice(1)}</> : row.label}
          </span>
          <span class="act-title">{row.title}</span>
          <span class="act-time meta">{stopping ? "stopping…" : row.time}</span>
        </button>
        {onMore && <button class="act-more-btn" aria-label={`Actions for ${row.title}`} onClick={onMore}><IconMore /></button>}
      </div>
    </>
  );
}

async function taskDetail(app: App, convId: string, taskId: string): Promise<string | null> {
  const s = app.ops.tasksState(convId);
  if (Date.now() - s.peek().at > 3000) await app.ops.listTasks(convId);
  const t = s.peek().tasks.find((x) => x.id === taskId);
  if (!t) return null;
  return [
    t.toolName ? `tool ${t.toolName}` : null,
    t.pid ? `pid ${t.pid}` : null,
    t.status,
    t.cwd ? `cwd ${t.cwd}` : null,
    t.outputPath ? `output ${t.outputPath}` : null,
    `id ${t.id}`,
  ].filter(Boolean).join(" · ");
}

/** Row tap: a subagent opens its conversation (PAR-309); everything else shows its actions. */
function onRow(app: App, convId: string, row: ActivityRow, close?: () => void, more = false): void {
  const task = row.task;
  if (row.kind === "goal") { openGoal(app, convId); return; }
  if (row.kind === "subagent" && task && !more) {
    close?.();
    app.openConversation(task.id);
    return;
  }
  if (row.kind === "integration") {
    const s = app.sidebar.conversations.value.get(convId)?.integrations?.find((i) => `sub:${i.id}` === row.key);
    openActionSheet({ title: `${row.label} · ${row.title}`, message: [s?.description, s?.sourceLabel ? `source ${s.sourceLabel}` : null, row.time].filter(Boolean).join(" · "), actions: [] });
    return;
  }
  if (!task) return;
  if (row.kind === "subagent") {
    openActionSheet({
      title: row.title,
      message: `Exocortex subagent · ${formatTaskElapsed(task.startedAt)}`,
      actions: [
        { label: "Open conversation", run: () => { close?.(); app.openConversation(task.id); } },
        { label: "Stop subagent", destructive: true, run: () => confirmAction({
          title: "Stop this subagent?", message: row.title, confirm: "Stop subagent",
          run: () => app.turns.stop(task.id, { parentId: convId, startedAt: task.startedAt }),
        }) },
      ],
    });
    return;
  }
  if (row.kind === "chrono") {
    const actions: SheetAction[] = [{ label: "Chrono schedules", run: () => openChrono(app, convId) }];
    if (task.id.startsWith("chrono:") && task.chronoMode === "wake") {
      actions.push({
        label: "Cancel schedule", destructive: true,
        run: () => confirmAction({ title: `Cancel ${chronoShortId(task.id)}?`, message: row.title, confirm: "Cancel schedule", run: () => void app.ops.chronoRequest(convId, { action: "cancel", scheduleId: task.id }).then((r) => {
          app.haptic("light");
          if (r.warning) showNotice(app, formatChronoResult(r), { level: "warning", reader: true });
        }, (e: unknown) => app.ui.toast(String(e instanceof Error ? e.message : e), "error")) }),
      });
    }
    openActionSheet({ title: row.title, message: `${row.label} · ${row.time}`, actions });
    return;
  }
  // Background work (Bash, Claude Code Agent/Workflow): details from list_tasks, exact stop.
  const open = (detail: string | null) => openActionSheet({
    title: row.title,
    message: detail ?? `${row.label} · ${row.time}`,
    actions: [
      { label: "Copy task id", run: () => app.copy(task.id) },
      {
        label: "Stop exact task", destructive: true,
        run: () => confirmAction({
          title: "Stop this task?", message: `${row.label} · ${row.title}`, confirm: "Stop task",
          run: () => void app.ops.stopTask(convId, task.id).catch((e: unknown) => app.ui.toast(`Stop failed: ${e instanceof Error ? e.message : String(e)}`, "error")),
        }),
      },
    ],
  });
  void taskDetail(app, convId, task.id).then(open, () => open(null));
}

export function ActivityList({ convId, close }: { convId: string; close?: () => void }) {
  const app = useApp();
  const input = useActivityRows(convId);
  const [expanded, setExpanded] = useState(false);
  const rows = activityRows(input, Date.now());
  useRepaintIn(nextRepaintMs(rows));
  const goalMsg = app.ops.goalMessage.value;
  if (!rows.length) return <><div class="ops-empty">No goal, tasks or subscriptions in this conversation.</div><WaitLine convId={convId} /></>;
  const fits = rows.length <= COLLAPSED_ROWS;
  const shown = expanded || fits ? rows : rows.slice(0, COLLAPSED_ROWS - 1);
  return (
    <div class="act-list">
      {shown.map((r) => <RowView key={r.key} row={r} onTap={() => onRow(app, convId, r, close)} {...(r.task ? { onMore: () => onRow(app, convId, r, close, true) } : {})} />)}
      <WaitLine convId={convId} />
      {!expanded && !fits && (
        <button class="act-more meta" onClick={() => setExpanded(true)}>▸ {rows.length - shown.length} more · tap to expand</button>
      )}
      {expanded && !fits && <button class="act-more meta" onClick={() => setExpanded(false)}>▴ collapse</button>}
      {goalMsg && goalMsg.convId === convId && Date.now() - goalMsg.at < 10 * 60_000 && <div class="meta act-goal-msg">{goalMsg.text}</div>}
    </div>
  );
}

/** The open conversation waiting for capacity or the network (connection_wait_status / usage-limit retry). */
function WaitLine({ convId }: { convId: string }) {
  const app = useApp();
  const st = app.transcripts.peek(convId)?.state.value;
  const waiting = app.sidebar.conversations.value.get(convId)?.providerWaiting;
  useRepaintIn(st?.retry?.resetAt ? 30_000 : null);
  const text = st?.retry?.resetAt
    ? `Waiting for the usage limit to reset · ${formatTaskCountdown(st.retry.resetAt)}`
    : st?.connectionWait ? `Waiting · ${st.connectionWait.label ?? "for the network"} · ${formatTaskElapsed(st.connectionWait.startedAt)}`
      : waiting ? "Waiting for provider capacity" : null;
  return text ? <div class="act-wait meta">{text}</div> : null;
}

function ActivitySheet({ convId, close }: { convId: string; close(): void }) {
  const app = useApp();
  useEffect(() => { void app.ops.listTasks(convId); }, [convId]);
  const summary = app.sidebar.conversations.value.get(convId);
  return (
    <div class="ops-sheet">
      <div class="ops-scroll">
        <ActivityList convId={convId} close={close} />
      </div>
      <div class="ops-footer-btns">
        <button class="btn secondary" onClick={() => openGoal(app, convId)}>Goal…</button>
        <button class="btn secondary" onClick={() => openChrono(app, convId)}>Chrono…</button>
        <span class="meta ops-footer-note">{summary?.title?.trim() || ""}</span>
      </div>
    </div>
  );
}

export function openActivity(app: App, convId: string): void {
  openSheet((close) => <ActivitySheet convId={convId} close={close} />, { title: "Activity", tall: true });
}
