/**
 * Slash commands for the ops features: /goal, /chrono, /btw, /accounts,
 * /usage, /system, /hide (TUI semantics; results as notices or sheets).
 */
import { expandMacros } from "../../commands/macros";
import { registerCommand } from "../../commands/registry";
import type { App } from "../../state/app";
import { CHRONO_USAGE, formatChronoResult, parseChronoArgs } from "../../state/ops/chrono";
import { parseGoalDuration } from "../../state/ops/time";
import { usageSummaryLine } from "../../state/ops/usage-view";
import { openAccounts } from "./accounts/Accounts";
import { openBtw } from "./btw/Btw";
import { openChrono } from "./chrono/Chrono";
import { showNotice } from "./common";
import { goalSummaryLine, openGoal } from "./goal/Goal";
import { openSystemPrompt } from "./system/SystemPrompt";
import { openTokens } from "./tokens/Tokens";

function needConv(app: App, name: string): string {
  const id = app.ui.openConvId.value;
  if (!id) throw new Error(`${name} needs an existing conversation.`);
  return id;
}

registerCommand({
  name: "goal",
  description: "Set/show/pause/resume/complete/clear a persistent goal",
  args: "[pause|resume|complete|clear|max-time <d> <objective>|<objective>]",
  async run(app, args) {
    let objective = args.trim();
    const convId = app.ui.openConvId.value;
    if (!objective) {
      if (!convId) throw new Error("Create or open a conversation before using /goal.");
      const goal = app.transcripts.peek(convId)?.current.goal ?? app.sidebar.conversations.value.get(convId)?.goal ?? null;
      if (!goal) { openGoal(app, convId); return; }
      showNotice(app, `Goal: ${goal.objective}\n${goalSummaryLine(goal)}${goal.reason ? `\n${goal.reason}` : ""}`, { title: "Goal" });
      return;
    }
    if (objective === "pause" || objective === "resume" || objective === "complete" || objective === "clear") {
      if (!convId) throw new Error("Create or open a conversation before using /goal.");
      await app.ops.setGoal(convId, objective);
      return;
    }
    let maxTimeMs: number | undefined;
    if (/^max-time(?:\s|$)/.test(objective)) {
      const m = /^max-time\s+(\S+)\s+([\s\S]+)$/.exec(objective);
      const parsed = m ? parseGoalDuration(m[1]!) : null;
      if (!m || parsed == null) throw new Error("Usage: /goal max-time <duration> <objective>, with a duration such as 9h2m1s, 8h3m, 1h, 5m or 2d");
      maxTimeMs = parsed;
      objective = m[2]!.trim();
    }
    if (/^--max-turns(?:[\s=]|$)/.test(objective)) throw new Error("--max-turns was removed. Use /goal max-time <duration> <objective>.");
    if (/(?:^|\s)(?:--)?un(?:pausable|completable)(?=\s|\/|$)|(?:^|\s)(?:pausable|completable)=/i.test(objective)) {
      throw new Error("Goal permission flags were removed. Use /goal <objective>; for recurring monitoring use Chrono.");
    }
    await app.ops.setGoal(convId, "set", objective, maxTimeMs);
  },
});

registerCommand({
  name: "chrono",
  description: "Schedule a message or shell command, once or repeating",
  args: "<when> <message|!command> | list | cancel <id|all>",
  needsConversation: true,
  async run(app, args) {
    const convId = needConv(app, "/chrono");
    if (args.trim() === "help") { showNotice(app, CHRONO_USAGE, { title: "Chrono" }); return; }
    const parsed = parseChronoArgs(args);
    if ("error" in parsed) throw new Error(parsed.error === CHRONO_USAGE ? parsed.error : `${parsed.error}\n${CHRONO_USAGE}`);
    if (parsed.action === "list") { openChrono(app, convId); return; }
    // Scheduled messages expand macros like any send (PAR-207).
    if (parsed.action === "create" && parsed.message) parsed.message = expandMacros(parsed.message, app.daemon.macroEnvironment.value);
    const r = await app.ops.chronoRequest(convId, parsed);
    app.haptic("light");
    showNotice(app, formatChronoResult(r), { title: "Chrono" });
  },
});

registerCommand({
  name: "btw",
  description: "Ask a read-only aside, or follow up in its open panel",
  args: "<query> | close",
  needsConversation: true,
  run(app, args) {
    const q = args.trim();
    if (q === "close") {
      const convId = app.ui.openConvId.value;
      if (!convId || !app.ops.btw.close(convId)) showNotice(app, "No /btw session is open.");
      return;
    }
    if (!q) throw new Error("Usage: /btw <query>\n       /btw close");
    const convId = app.ui.openConvId.value;
    if (!convId) throw new Error("Open a conversation before using /btw.");
    openBtw(app, convId, q);
  },
});

registerCommand({
  name: "accounts",
  description: "Every Claude and OpenAI account: sign-in, usage, conversations",
  run(app) {
    openAccounts(app);
  },
});

registerCommand({
  name: "usage",
  description: "Show usage limits (reset credits are display-only on phone)",
  args: "[reset]",
  run(app, args) {
    const a = args.trim().toLowerCase();
    if (a === "reset") throw new Error("Usage resets are not used from the phone yet. Run /usage reset in the TUI.");
    if (a) throw new Error("Usage: /usage");
    const convId = app.ui.openConvId.value;
    const provider = (convId && app.sidebar.conversations.value.get(convId)?.provider) || app.daemon.defaults.value?.defaults.provider || "anthropic";
    const lines = [...app.ops.usage.byProvider.value.entries()].filter(([, e]) => e.usage).map(([p, e]) => usageSummaryLine(p, e.usage));
    if (!lines.length) { showNotice(app, app.client.status.value === "ready" ? "Waiting for provider usage…" : "Connect to load usage"); return; }
    const own = lines.find((l) => l.toLowerCase().startsWith(String(provider).toLowerCase())) ?? lines[0]!;
    showNotice(app, lines.length > 1 ? lines.join("\n") : own, { title: "Usage" });
  },
});

registerCommand({
  name: "system",
  description: "Show the effective system prompt",
  run(app) {
    openSystemPrompt(app, app.ui.openConvId.value);
  },
});

registerCommand({
  name: "hide",
  description: "Censor emails in Accounts and usage",
  args: "[on|off]",
  run(app, args) {
    const a = args.trim().toLowerCase();
    const next = a === "on" ? true : a === "off" ? false : !app.settings.value.value.hideSensitiveInfo;
    if (a && a !== "on" && a !== "off") throw new Error("Usage: /hide [on|off]");
    app.settings.update({ hideSensitiveInfo: next });
    showNotice(app, `Sensitive info ${next ? "hidden" : "shown"}.`);
  },
});

registerCommand({
  name: "tokens",
  description: "Token statistics: totals, daily heatmap, models, providers, sources, cost",
  run() {
    openTokens();
  },
});
