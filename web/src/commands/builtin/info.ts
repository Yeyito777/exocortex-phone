/**
 * Informational and phone-local commands: /help, /theme, /usage, /ping,
 * /time, /convo, /accounts (PAR-212, 228, 229, 231..233).
 */
import type { ConsumeUsageResetCommand, UsageResetResultEvent } from "../../daemon/types";
import type { App } from "../../state/app";
import { isThemeName, THEMES } from "../../theme/themes";
import { macroCatalog } from "../macros";
import { rankedCommands, registerCommand, type SlashCommand } from "../registry";

const fallback = (cmd: SlashCommand) => registerCommand(cmd, { fallback: true });

fallback({
  name: "help",
  description: "Commands and macros",
  rank: 1,
  run(app, _args, ctx) {
    ctx.noArgs();
    const cmds = rankedCommands().map((c) => `/${c.name} — ${c.description}${c.usage && c.usage !== `/${c.name}` ? `\n    ${c.usage}` : ""}`);
    const macros = macroCatalog(app.daemon.macroEnvironment.value).items.map((m) => `${m.name} — ${m.desc}`);
    ctx.notice([
      "PHONE COMMANDS", ...cmds, "",
      "MACROS", ...macros, "",
      "Macros expand inline anywhere in a message, including nested arguments. Tap a suggestion to insert it; completion never runs or sends. Tap Run for commands, Send for messages.",
      "Inline modifiers anywhere in a message: /model <provider> <model>, /effort <level>, /fast [on|off], /ultrafast [on|off], /queue [target].",
      "Start with // to send a literal slash. Unknown commands are rejected, never sent to the model.",
    ].join("\n"), { reader: true, title: "Help" });
  },
});

fallback({
  name: "theme",
  description: "Show or change phone theme",
  usage: `/theme ${Object.keys(THEMES).join("|")}`,
  rank: 15,
  choices: Object.keys(THEMES).map((name) => ({ name, desc: `${name[0]!.toUpperCase()}${name.slice(1)} theme` })),
  run(app, _args, ctx) {
    const [name, extra] = ctx.argv;
    if (!name) {
      ctx.notice(`Theme: ${app.settings.value.value.theme}\nAvailable: ${Object.keys(THEMES).join(", ")}`);
      return;
    }
    if (extra || !isThemeName(name.toLowerCase())) ctx.fail(`Usage: /theme ${Object.keys(THEMES).join("|")}`);
    app.settings.update({ theme: name.toLowerCase() as keyof typeof THEMES });
  },
});

function usageSummary(app: App): string {
  const usage = app.daemon.usage.value;
  const blocks = Object.entries(usage).sort(([a], [b]) => a.localeCompare(b)).map(([provider, u]) => {
    if (!u) return `${provider}\nUsage unavailable`;
    const cap = u.capacity ?? 100;
    const lines = ([["5-hour", u.fiveHour], ["Weekly", u.sevenDay]] as const).flatMap(([title, w]) => {
      if (!w) return [];
      const remaining = Math.max(0, Math.round(((cap - w.utilization) / cap) * 100));
      return [`${title}: ${remaining}% remaining${w.resetsAt ? ` · resets ${new Date(w.resetsAt).toLocaleString()}` : ""}`];
    });
    if (u.resetCredits?.availableCount) lines.push(`Resets available: ${u.resetCredits.availableCount} (/usage reset)`);
    return `${provider}\n${lines.length ? lines.join("\n") : "Usage unavailable"}`;
  });
  return blocks.length ? blocks.join("\n\n") : "Usage has not arrived yet.";
}

fallback({
  name: "usage",
  description: "Show remaining provider usage",
  usage: "/usage [reset]",
  rank: 50,
  choices: [{ name: "reset", desc: "Use an earned OpenAI usage-limit reset" }],
  async run(app, _args, ctx) {
    const [arg, extra] = ctx.argv;
    if (!arg) { ctx.notice(usageSummary(app)); return; }
    if (arg.toLowerCase() !== "reset" || extra) ctx.fail("Usage: /usage reset");
    const g = app.generation.complete(ctx.convId, ctx.draftId);
    if (g.provider !== "openai") ctx.fail("Usage resets are only supported for OpenAI.");
    const cmd: ConsumeUsageResetCommand = { type: "consume_usage_reset", provider: "openai" };
    const e = await app.client.request<UsageResetResultEvent>(cmd, { accept: (x) => x.type === "usage_reset_result" });
    ctx.notice(`Usage reset: ${e.outcome} · ${e.windowsReset} window${e.windowsReset === 1 ? "" : "s"} reset${e.remainingResets !== undefined ? ` · ${e.remainingResets} left` : ""}`);
  },
});

fallback({
  name: "ping",
  description: "Daemon round-trip time; /ping notif|off sets the finish notification",
  usage: "/ping [notif|off]",
  rank: 51,
  choices: [
    { name: "notif", desc: "Notify when a response finishes in the background" },
    { name: "off", desc: "No finish notifications" },
  ],
  async run(app, _args, ctx) {
    const [arg, extra] = ctx.argv;
    if (extra) ctx.fail("Usage: /ping [notif|off]");
    if (arg === "notif" || arg === "off") {
      app.settings.update({ notifyOnComplete: arg === "notif" });
      ctx.notice(arg === "notif" ? "Stream-finished ping set to notif." : "Stream-finished ping disabled.");
      return;
    }
    if (arg) ctx.fail("Usage: /ping [notif|off]");
    const t0 = performance.now();
    await app.client.request({ type: "ping", updateStatusOnly: true }, { accept: (e) => e.type === "pong" });
    ctx.notice(`Daemon round trip: ${Math.round(performance.now() - t0)} ms · finish notifications ${app.settings.value.value.notifyOnComplete ? "on" : "off"}`);
  },
});

fallback({
  name: "time",
  description: "Show the timestamp of a recent chat message",
  usage: "/time [n]",
  rank: 52,
  run(app, _args, ctx) {
    if (ctx.argv.length > 1 || (ctx.argv[0] !== undefined && !/^\d+$/.test(ctx.argv[0]))) ctx.fail("Usage: /time [n]");
    const id = ctx.requireConversation();
    const s = app.transcripts.peek(id)?.current;
    const history = (s?.messages ?? []).filter((m) => m.kind === "user" || m.kind === "assistant") as { metadata?: { startedAt?: number } | null }[];
    if (s?.pending) history.push(s.pending);
    if (!history.length) { ctx.notice("No chat messages yet."); return; }
    const n = Number(ctx.argv[0] ?? 0);
    if (n >= history.length) { ctx.notice(`Only ${history.length} chat message${history.length === 1 ? "" : "s"} loaded.`); return; }
    const at = history[history.length - 1 - n]!.metadata?.startedAt;
    ctx.notice(typeof at === "number" ? new Date(at).toLocaleString() : "No timestamp available for that message.");
  },
});

fallback({
  name: "convo",
  description: "Copy conversation info",
  needsConversation: true,
  rank: 53,
  run(app, _args, ctx) {
    ctx.noArgs();
    const id = ctx.requireConversation();
    const c = app.sidebar.conversations.value.get(id);
    const g = app.generation.forConversation(id);
    const flags = [c?.pinned && "pinned", c?.marked && "starred", g.fastMode === "ultrafast" ? "ultrafast" : g.fastMode && "fast"].filter(Boolean).join(", ");
    const lines = [
      `Title:    ${c?.title || "(untitled)"}`, `ID:       ${id}`, `Provider: ${g.provider ?? "?"}`, `Model:    ${g.model ?? "?"}`,
      `Effort:   ${g.effort ?? "?"}`, `Fast:     ${g.fastMode === "ultrafast" ? "ultrafast" : g.fastMode ? "on" : "off"}`,
      `Messages: ${c?.messageCount ?? "?"}`, `Created:  ${c ? new Date(c.createdAt).toLocaleString() : "unknown"}`,
      `Updated:  ${c ? new Date(c.updatedAt).toLocaleString() : "unknown"}`, ...(flags ? [`Flags:    ${flags}`] : []),
    ];
    app.bridge.send("clipboard.writeText", { text: lines.join("\n") });
    app.haptic("light");
    ctx.notice("Conversation info copied to clipboard.");
  },
});

fallback({
  name: "accounts",
  description: "Open accounts and usage",
  rank: 54,
  run(app, _args, ctx) {
    ctx.noArgs();
    app.setPage("settings");
  },
});

/** TUI commands that do not apply on the phone; rejected with a pointer rather than "unknown". */
export const NOT_ON_PHONE: Record<string, string> = {
  "/quit": "The phone app has no /quit.",
  "/exit": "The phone app has no /exit.",
  "/ssh": "/ssh routes a terminal TUI; the phone always talks to its own daemon.",
  "/login": "/login isn't supported on phone yet. Sign in from the TUI.",
  "/logout": "/logout isn't supported on phone yet. Use the TUI.",
  "/account": "/account isn't supported on phone yet. Use the TUI.",
  "/folders": "Folder view settings live in the sidebar on phone.",
};
