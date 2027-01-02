/**
 * Floating chips under the chat header (absolutely positioned, so the
 * transcript never shifts). The chat view keeps its messages clear: only an
 * aside he asked for floats there, the rest is in the header and its menu.
 * Elsewhere also the activity chip with the task count
 * (PAR-299), the BTW chip while this conversation has an aside, and the
 * Scratchpad chip with its card (PAR-409).
 */
import { activityCount, CHRONO_FALLBACK, EXO_FALLBACK, GOAL_FALLBACK, BASH_FALLBACK } from "../../../state/ops/activity";
import { btwBusy } from "../../../state/ops/btw";
import { useApp } from "../../context";
import { useActivityRows } from "../activity/rows";
import { openActivity, openBtw } from "../open";
import { compactUsage } from "../../../state/ops/usage-view";
import { UsageChip } from "../usage/Usage";
import { ScratchpadCard, ScratchpadChip } from "./Scratchpad";

function ActivityChip({ convId }: { convId: string }) {
  const app = useApp();
  const input = useActivityRows(convId);
  const n = activityCount(input);
  if (!n) return null;
  const tasks = input.summary?.tasks ?? [];
  const goalOn = !!input.goal && input.goal.status !== "complete";
  const color = (name: string, fb: string) => input.tools.get(name)?.color ?? fb;
  const glyphs: { g: string; c: string }[] = [];
  if (goalOn) glyphs.push({ g: input.goal!.status === "active" ? "◆" : "◇", c: color("goal", GOAL_FALLBACK) });
  if (tasks.some((t) => t.kind === "subagent" || (t.kind === "background" && (t.toolName === "Agent" || t.toolName === "Workflow")))) glyphs.push({ g: "◆", c: color("exo", EXO_FALLBACK) });
  if (tasks.some((t) => t.kind === "chrono" && t.chronoMode !== "wait")) glyphs.push({ g: "◷", c: color("chrono", CHRONO_FALLBACK) });
  if (tasks.some((t) => t.kind === "background" && t.toolName !== "Agent" && t.toolName !== "Workflow")) glyphs.push({ g: "$", c: color("bash", BASH_FALLBACK) });
  return (
    <button class="chat-chip" onClick={() => openActivity(app, convId)} aria-label={`Activity: ${n} item${n === 1 ? "" : "s"}`}>
      <span class="chat-chip-inner">
        {glyphs.map((x, i) => <span key={i} style={{ color: x.c }}>{x.g}</span>)}
        <span class="eyebrow">Tasks</span>
        <span class="chat-chip-count">{n}</span>
      </span>
    </button>
  );
}

function BtwChip({ convId }: { convId: string }) {
  const app = useApp();
  const panel = app.ops.btw.panel(convId).value;
  if (!panel) return null;
  const busy = btwBusy(panel);
  const last = panel.turns[panel.turns.length - 1];
  return (
    <button class="chat-chip" onClick={() => openBtw(app, convId)} aria-label={`Aside: ${busy ? last?.status || "answering" : "answered"}. Open.`}>
      <span class="chat-chip-inner">
        {busy ? <span class="spinner chat-chip-spin" /> : <span class="chat-chip-dot" />}
        <span class="eyebrow">BTW</span>
        <span class="chat-chip-status">{busy ? last?.status || "Thinking…" : panel.phase === "error" ? "error" : `${panel.turns.length}`}</span>
      </span>
    </button>
  );
}

/** The compact usage chip (PAR-287) surfaces here once this chat's provider is at ≤ 20% of a window. */
function UsageWarnChip({ convId }: { convId: string }) {
  const app = useApp();
  const provider = app.sidebar.conversations.value.get(convId)?.provider;
  const c = provider ? compactUsage(app.ops.usage.get(provider)) : null;
  if (!c || c.tone === "accent" || !provider) return null;
  return <UsageChip provider={provider} />;
}

export function ChatOverlays({ convId }: { convId: string | null }) {
  const app = useApp();
  if (!convId) return null;
  if (app.viewOf(convId) === "chat") {
    return (
      <>
        <div class="chat-chips"><BtwChip convId={convId} /></div>
        <ScratchpadCard convId={convId} />
      </>
    );
  }
  return (
    <>
      <div class="chat-chips">
        <UsageWarnChip convId={convId} />
        <BtwChip convId={convId} />
        <ActivityChip convId={convId} />
        <ScratchpadChip convId={convId} />
      </div>
      <ScratchpadCard convId={convId} />
    </>
  );
}
