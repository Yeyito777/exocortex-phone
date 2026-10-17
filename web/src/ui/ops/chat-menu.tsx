/** Ops entries in the conversation menu: activity, goal, Chrono, BTW, system prompt, accounts & usage. */
import { accountsLikelyAvailable } from "../../state/ops/accounts-view";
import { activityCount } from "../../state/ops/activity";
import { btwBusy } from "../../state/ops/btw";
import { compactUsage } from "../../state/ops/usage-view";
import { registerChatMenuActions } from "../chat/menu";
import { openAccounts } from "./accounts/Accounts";
import { openActivity } from "./activity/Activity";
import { openBtw } from "./btw/Btw";
import { openChrono } from "./chrono/Chrono";
import { openGoal, goalSummaryLine } from "./goal/Goal";
import { IconAside, IconChrono, IconGauge, IconGoal, IconPrompt, IconTasks } from "./icons";
import { openSystemPrompt } from "./system/SystemPrompt";
import { openUsage } from "./usage/Usage";

registerChatMenuActions("ops", (app, convId) => {
  const summary = app.sidebar.conversations.value.get(convId);
  const goal = app.transcripts.peek(convId)?.current.goal ?? summary?.goal ?? null;
  const n = activityCount({ summary, goal, tools: app.daemon.tools.value, styles: app.daemon.externalStyles.value });
  const btw = app.ops.btw.peek(convId);
  const provider = summary?.provider ?? "anthropic";
  const usage = compactUsage(app.ops.usage.get(provider));
  const multi = accountsLikelyAvailable(app.ops.usage.get("anthropic"), app.ops.accounts.snapshot.peek());
  return [
    { label: "Activity & tasks", detail: n ? `${n} item${n === 1 ? "" : "s"}` : "Nothing running", icon: <IconTasks />, run: () => openActivity(app, convId) },
    { label: "Goal", detail: goal ? goalSummaryLine(goal) : "Set an objective", icon: <IconGoal />, run: () => openGoal(app, convId) },
    { label: "Chrono schedules", detail: "Schedule a message or command", icon: <IconChrono />, run: () => openChrono(app, convId) },
    { label: "Ask aside (BTW)", detail: btw ? (btwBusy(btw) ? "Answering…" : `${btw.turns.length} answered`) : "A side question that stays out of the chat", icon: <IconAside />, run: () => openBtw(app, convId) },
    { label: "System prompt", detail: "Read the effective prompt", icon: <IconPrompt />, run: () => openSystemPrompt(app, convId) },
    {
      label: multi ? "Accounts & usage" : "Usage limits",
      detail: usage ? `5h ${usage.fiveHour == null ? "?" : Math.round(usage.fiveHour)}% · weekly ${usage.weekly == null ? "?" : Math.round(usage.weekly)}% left` : "Provider limits",
      icon: <IconGauge />,
      run: () => (multi ? openAccounts(app) : openUsage()),
    },
  ];
});
