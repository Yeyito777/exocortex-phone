/**
 * Slash commands for the ops features: /goal, /chrono, /btw, /accounts,
 * /usage, /system, /hide, /tokens (TUI semantics; results as notices, panels
 * as sheets loaded on first use).
 */
import { chronoShortId } from "../../daemon/protocol/chrono";
import { expandMacros } from "../../commands/macros";
import { registerCommand } from "../../commands/registry";
import { goalSummaryLine, parseGoalDuration } from "../../state/ops/time";
import { usageSummaryLine } from "../../state/ops/usage-view";
import { openAccounts, openBtw, openChrono, openGoal, openSystemPrompt, openTokens } from "./open";

registerCommand({
  name: "goal",
  description: "Show, set, pause, resume, complete or clear a goal",
  usage: "/goal [objective|max-time <duration> <objective>|pause|resume|complete|clear]",
  argNames: ["action"],
  rank: 36,
  choices: [
    { name: "pause", desc: "stop goal work until explicitly resumed" },
    { name: "resume", desc: "resume a paused or blocked goal" },
    { name: "complete", desc: "mark complete and retain the result" },
    { name: "clear", desc: "remove the goal" },
    { name: "max-time", desc: "optional active-time limit, e.g. 9h2m1s, 8h3m, 5m, 2d" },
  ],
  async run(app, args, ctx) {
    let objective = args.trim();
    const convId = ctx.convId;
    if (!objective) {
      if (!convId) ctx.fail("Create or open a conversation before using /goal.");
      const goal = app.transcripts.peek(convId!)?.current.goal ?? app.sidebar.conversations.value.get(convId!)?.goal ?? null;
      if (!goal) { openGoal(app, convId!); return; }
      ctx.notice(`Goal: ${goal.objective}\n${goalSummaryLine(goal)}${goal.reason ? `\n${goal.reason}` : ""}`, { title: "Goal" });
      return;
    }
    if (objective === "pause" || objective === "resume" || objective === "complete" || objective === "clear") {
      if (!convId) ctx.fail("Create or open a conversation before using /goal.");
      await app.ops.setGoal(convId, objective);
      return;
    }
    let maxTimeMs: number | undefined;
    if (/^max-time(?:\s|$)/.test(objective)) {
      const m = /^max-time\s+(\S+)\s+([\s\S]+)$/.exec(objective);
      const parsed = m ? parseGoalDuration(m[1]!) : null;
      if (!m || parsed == null) ctx.fail("Usage: /goal max-time <duration> <objective>, with a duration such as 9h2m1s, 8h3m, 1h, 5m or 2d");
      maxTimeMs = parsed!;
      objective = m![2]!.trim();
    }
    if (/^--max-turns(?:[\s=]|$)/.test(objective)) ctx.fail("--max-turns was removed. Use /goal max-time <duration> <objective>.");
    if (/(?:^|\s)(?:--)?un(?:pausable|completable)(?=\s|\/|$)|(?:^|\s)(?:pausable|completable)=/i.test(objective)) {
      ctx.fail("Goal permission flags were removed. Use /goal <objective>; for recurring monitoring use Chrono.");
    }
    await app.ops.setGoal(convId, "set", objective, maxTimeMs, ctx.draftId);
  },
});

registerCommand({
  name: "chrono",
  description: "Schedule a message or shell command, once or repeating",
  usage: "/chrono <when> <message|!command> · /chrono list · /chrono cancel <id|all>",
  argNames: (w) => (w.length === 0 ? "action" : w.length === 1 && w[0] === "cancel" ? "schedule" : w.length === 1 && w[0] === "every" ? "interval" : undefined),
  needsConversation: true,
  rank: 37,
  getArgs: (app) => {
    const convId = app.ui.openConvId.value;
    const tasks = convId ? app.sidebar.conversations.value.get(convId)?.tasks ?? [] : [];
    const schedules = tasks.filter((t) => t.kind === "chrono" && t.chronoMode === "wake" && t.id.startsWith("chrono:"));
    return {
      "/chrono": [
        { name: "list", desc: "show this conversation's schedules" },
        { name: "cancel", desc: "cancel a schedule" },
        { name: "in", desc: "once after a delay: in 2h 30m <message>" },
        { name: "at", desc: "once at a time: at tomorrow 9am <message>" },
        { name: "every", desc: "repeat: every day at 9am <message>" },
        { name: "help", desc: "show the time syntax" },
      ],
      "/chrono cancel": [
        ...schedules.map((t) => ({ name: chronoShortId(t.id), desc: t.title })),
        ...(schedules.length ? [{ name: "all", desc: "cancel every schedule in this conversation" }] : []),
      ],
      "/chrono every": [
        { name: "day", desc: "every day at 9am <message>" },
        { name: "weekday", desc: "Monday to Friday: every weekday at 8:30 <message>" },
        { name: "weekend", desc: "Saturday and Sunday" },
        { name: "week", desc: "every week at fri 17:00 <message>" },
        { name: "month", desc: "every month at 2026-11-01 9am <message>" },
        { name: "hour", desc: "every hour, or every 2h, 90m …" },
      ],
    };
  },
  async run(app, args, ctx) {
    const convId = ctx.requireConversation();
    const { CHRONO_USAGE, formatChronoResult, parseChronoArgs } = await import("../../state/ops/chrono");
    if (args.trim() === "help") { ctx.notice(CHRONO_USAGE, { title: "Chrono" }); return; }
    const parsed = parseChronoArgs(args);
    if ("error" in parsed) ctx.fail(parsed.error === CHRONO_USAGE ? parsed.error : `${parsed.error}\n${CHRONO_USAGE}`);
    const req = parsed as Exclude<typeof parsed, { error: string }>;
    if (req.action === "list") { openChrono(app, convId); return; }
    // Scheduled messages expand macros like any send (PAR-207).
    if (req.action === "create" && req.message) req.message = expandMacros(req.message, app.daemon.macroEnvironment.value);
    const r = await app.ops.chronoRequest(convId, req);
    app.haptic("light");
    ctx.notice(formatChronoResult(r), { title: "Chrono", level: r.warning ? "warning" : "info" });
  },
});

registerCommand({
  name: "btw",
  description: "Ask a read-only aside, or follow up in its open panel",
  usage: "/btw <query> · /btw close",
  needsConversation: true,
  async run(app, args, ctx) {
    const convId = ctx.requireConversation();
    const q = args.trim();
    if (q === "close") {
      if (!app.ops.btw.close(convId)) ctx.notice("No /btw session is open.");
      return;
    }
    if (!q) ctx.fail("Usage: /btw <query>\n       /btw close");
    const error = app.ops.btw.ask(convId, q);
    if (error) ctx.fail(error);
    openBtw(app, convId);
  },
});

registerCommand({
  name: "accounts",
  description: "Every Claude and OpenAI account: sign-in, usage, conversations",
  rank: 54,
  async run(app, _args, ctx) {
    ctx.noArgs();
    openAccounts(app);
  },
});

registerCommand({
  name: "usage",
  description: "Show remaining provider usage (resets are used from the TUI)",
  usage: "/usage",
  rank: 50,
  run(app, args, ctx) {
    const a = args.trim().toLowerCase();
    if (a === "reset") ctx.fail("Usage resets are not used from the phone yet. Run /usage reset in the TUI.");
    ctx.noArgs();
    const lines = [...app.ops.usage.byProvider.value.entries()].filter(([, e]) => e.usage).map(([p, e]) => usageSummaryLine(p, e.usage));
    if (!lines.length) { ctx.notice(app.client.status.value === "ready" ? "Waiting for provider usage…" : "Connect to load usage"); return; }
    ctx.notice(lines.join("\n"), { title: "Usage" });
  },
});

registerCommand({
  name: "system",
  description: "Show the effective system prompt",
  rank: 35,
  async run(app, _args, ctx) {
    ctx.noArgs();
    openSystemPrompt(app, ctx.convId);
  },
});

registerCommand({
  name: "hide",
  description: "Censor emails in Accounts and usage",
  usage: "/hide [on|off]",
  argNames: ["setting"],
  choices: [{ name: "on", desc: "Hide emails" }, { name: "off", desc: "Show emails" }],
  run(app, args, ctx) {
    const a = args.trim().toLowerCase();
    if (a && a !== "on" && a !== "off") ctx.fail("Usage: /hide [on|off]");
    const next = a === "on" ? true : a === "off" ? false : !app.settings.value.value.hideSensitiveInfo;
    app.settings.update({ hideSensitiveInfo: next });
    ctx.notice(`Sensitive info ${next ? "hidden" : "shown"}.`);
  },
});

registerCommand({
  name: "tokens",
  description: "Token statistics: totals, daily heatmap, models, providers, sources, cost",
  async run(_app, _args, ctx) {
    ctx.noArgs();
    openTokens();
  },
});
