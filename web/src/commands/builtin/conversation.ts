/**
 * Conversation commands: /new, /stop, /rename, /replay, /compact, /trim,
 * /instructions, /system, /goal, /chrono, /queue, /reload
 * (PAR-213, 218..227, 233). Feature modules that own a richer flow (goal
 * panel, BTW panel, …) can replace these: they are fallback registrations.
 */
import type { ChronoResultEvent, ConversationCreatedEvent, GoalUpdatedEvent, SystemPromptEvent } from "../../daemon/types";
import type { App } from "../../state/app";
import { newConversationId } from "../../util/id";
import { chronoShortId } from "../../daemon/protocol/chrono";
import { CHRONO_USAGE, formatChronoResult, parseChronoArgs, parseGoalDuration } from "../chrono";
import { expandMacros } from "../macros";
import { queueTargetItems } from "../queuetargets";
import { registerCommand, type CommandContext, type SlashCommand } from "../registry";

const fallback = (cmd: SlashCommand) => registerCommand(cmd, { fallback: true });
const ack = { accept: (e: { type: string }) => e.type === "ack" };
const MARK_EMOJIS = ["🕐", "🔥", "🧪", "📝", "🐛", "💡", "🔒", "✅", "📡"];

function hasHistory(app: App, convId: string): boolean {
  const s = app.transcripts.peek(convId)?.current;
  if (s?.messages.some((m) => m.kind === "user" || m.kind === "assistant") || s?.pending) return true;
  return (app.sidebar.conversations.value.get(convId)?.messageCount ?? 0) > 0;
}

/**
 * Create a conversation without a first message (for /goal, /instructions in
 * a draft), with the draft's explicit overrides, then open it.
 */
export async function createEmptyConversation(app: App, ctx: CommandContext, extra: { title?: string; goalObjective?: string; goalMaxTimeMs?: number } = {}): Promise<string> {
  const convId = newConversationId();
  const folderId = app.ui.newChatFolderId.value;
  const o = app.generation.wireOverrides(ctx.draftId);
  await app.client.request<ConversationCreatedEvent>({
    type: "new_conversation", convId, folderId, ...o, ...extra,
  }, { accept: (e) => e.type === "conversation_created" });
  app.generation.setDraftConfig(ctx.draftId, {});
  if (app.ui.openConvId.value === null && app.currentDraftId() === ctx.draftId) app.openConversation(convId);
  return convId;
}

fallback({
  name: "new",
  description: "New chat; created on first message",
  rank: 20,
  run(app, _args, ctx) {
    ctx.noArgs();
    const open = app.ui.openConvId.value;
    const folderId = open ? app.sidebar.conversations.value.get(open)?.folderId ?? null : app.ui.newChatFolderId.value;
    app.openConversation(null, { folderId });
  },
});

fallback({
  name: "stop",
  description: "Stop generation",
  needsConversation: true,
  rank: 21,
  async run(app, _args, ctx) {
    ctx.noArgs();
    const id = ctx.requireConversation();
    if (!app.isStreaming(id)) ctx.fail("Nothing is generating.");
    await app.abort(id);
  },
});

fallback({
  name: "rename",
  description: "Rename chat; no title generates one",
  usage: "/rename [title]",
  needsConversation: true,
  rank: 30,
  async run(app, args, ctx) {
    const id = ctx.requireConversation();
    const raw = args.trim();
    if (!raw) {
      await app.client.request({ type: "generate_title", convId: id }, ack);
      ctx.notice("Generating a title…");
      return;
    }
    const prev = app.sidebar.conversations.value.get(id)?.title ?? "";
    const mark = MARK_EMOJIS.find((e) => prev.startsWith(`${e} `));
    const title = mark ? `${mark} ${raw}` : raw;
    app.sidebar.patch(id, { title });
    try {
      await app.client.request({ type: "rename_conversation", convId: id, title }, ack);
    } catch (err) {
      app.sidebar.patch(id, { title: prev });
      throw err;
    }
  },
});

/** /replay and /compact: idle unless deferred with /queue (submit.ts handles that). */
function turnCommand(name: "replay" | "compact", type: "replay_conversation" | "compact_conversation", description: string, rank: number) {
  fallback({
    name,
    description,
    usage: `/${name}`,
    needsConversation: true,
    rank,
    async run(app, _args, ctx) {
      if (ctx.argv.length) ctx.fail(`Usage: /${name}`);
      const id = ctx.requireConversation();
      if (app.isStreaming(id)) ctx.fail(`Cannot ${name} the conversation while it is streaming.`);
      if (!hasHistory(app, id)) ctx.fail(`No conversation history to ${name}.`);
      const startedAt = Date.now();
      await app.client.request({ type, convId: id, startedAt }, {
        accept: () => true,
        resolveOn: (e) => (e as { convId?: string }).convId === id && (e as { startedAt?: number }).startedAt === startedAt,
      });
    },
  });
}
turnCommand("replay", "replay_conversation", "Replay now, or combine with /queue [target] to defer", 31);
turnCommand("compact", "compact_conversation", "Compact now, or combine with /queue [target] to defer", 32);

/** Commands `/queue` may defer: the daemon runs them when the target is idle. */
export const QUEUEABLE = new Set(["/replay", "/compact"]);

function trimHelp(app: App, convId: string | null): string {
  const tokens = convId ? app.transcripts.peek(convId)?.current.contextTokens ?? null : null;
  const g = app.generation.complete(convId, app.currentDraftId());
  const max = app.daemon.providers.value.find((p) => p.id === g.provider)?.models.find((m) => m.id === g.model)?.maxContext ?? null;
  return [
    `Current context: ${tokens != null ? tokens.toLocaleString("en-US") : "unknown"} / ${max != null ? max.toLocaleString("en-US") : "unknown"} tokens`,
    "Usage:", "  /trim messages <n>", "  /trim thinking <n>", "  /trim toolresults <n>", "",
    "messages   Removes the oldest history entries first.",
    "thinking   Removes thinking blocks from the oldest assistant turns first.",
    "toolresults Replaces the oldest tool result payloads with placeholders first.",
    ...(g.provider === "anthropic" ? ["", "Claude Code resumes its own session, which keeps trimmed content; /compact shrinks its context."] : []),
  ].join("\n");
}

fallback({
  name: "trim",
  description: "Trim messages, thinking, or toolresults",
  usage: "/trim messages|thinking|toolresults <count>",
  rank: 33,
  choices: [
    { name: "messages", desc: "Trim oldest history entries first" },
    { name: "thinking", desc: "Strip oldest assistant thinking blocks first" },
    { name: "toolresults", desc: "Strip oldest tool result payloads first" },
  ],
  async run(app, _args, ctx) {
    const [mode, n] = ctx.argv;
    if (!mode) { ctx.notice(trimHelp(app, ctx.convId)); return; }
    if (mode !== "messages" && mode !== "thinking" && mode !== "toolresults") ctx.fail(`Unknown trim mode: ${mode}. Usage: /trim messages|thinking|toolresults <count>`);
    if (ctx.argv.length !== 2) ctx.fail("Usage: /trim messages|thinking|toolresults <count>");
    const id = ctx.requireConversation();
    if (app.isStreaming(id)) ctx.fail("Cannot trim the conversation while it is streaming.");
    const count = /^\d+$/.test(n!) ? Number(n) : 0;
    if (!Number.isSafeInteger(count) || count <= 0) ctx.fail("Trim count must be a positive integer.");
    await app.client.request({ type: "trim_conversation", convId: id, mode: mode as "messages", count }, ack);
  },
});

fallback({
  name: "instructions",
  description: "Show, set, or clear instructions",
  usage: "/instructions [text|clear]",
  rank: 34,
  choices: [{ name: "clear", desc: "Clear instructions" }],
  async run(app, args, ctx) {
    const text = args.trim();
    if (!text) {
      const id = ctx.convId;
      const instr = id ? app.transcripts.peek(id)?.current.messages.find((m) => m.kind === "instructions") : undefined;
      const body = instr && "text" in instr ? instr.text.trim() : "";
      ctx.notice(body ? `Current instructions:\n${body}` : "No system instructions set for this conversation.");
      return;
    }
    if (text === "clear") {
      if (!ctx.convId) { ctx.notice("No system instructions set for this conversation."); return; }
      await app.client.request({ type: "set_system_instructions", convId: ctx.convId, text: "" }, ack);
      ctx.notice("Instructions cleared.");
      return;
    }
    // With no conversation open, create one first and apply the instructions to it.
    const id = ctx.convId ?? await createEmptyConversation(app, ctx, { title: "" });
    await app.client.request({ type: "set_system_instructions", convId: id, text }, ack);
    if (ctx.convId) ctx.notice("Instructions set.");
  },
});

fallback({
  name: "system",
  description: "Inspect effective system prompt",
  rank: 35,
  async run(app, _args, ctx) {
    ctx.noArgs();
    const e = await app.client.request<SystemPromptEvent>({ type: "get_system_prompt", ...(ctx.convId ? { convId: ctx.convId } : {}) }, { accept: (x) => x.type === "system_prompt" });
    ctx.notice(e.systemPrompt, { reader: true, title: "System prompt" });
  },
});

fallback({
  name: "goal",
  description: "Show, set, pause, resume, complete or clear a goal",
  usage: "/goal [objective|max-time <duration> <objective>|pause|resume|complete|clear]",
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
    let action: "show" | "set" | "pause" | "resume" | "complete" | "clear" = "show";
    let maxTimeMs: number | undefined;
    if (["pause", "resume", "complete", "clear"].includes(objective)) action = objective as typeof action;
    else if (objective) {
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
      action = "set";
    }
    if (!ctx.convId) {
      if (action !== "set") ctx.fail("/goal needs an existing conversation.");
      await createEmptyConversation(app, ctx, { goalObjective: objective, ...(maxTimeMs !== undefined ? { goalMaxTimeMs: maxTimeMs } : {}) });
      return;
    }
    const e = await app.client.request<GoalUpdatedEvent>({
      type: "set_goal", convId: ctx.convId, action,
      ...(action === "set" ? { objective } : {}), ...(maxTimeMs !== undefined ? { maxTimeMs } : {}),
    }, { accept: (x) => x.type === "goal_updated" });
    const g = e.goal;
    ctx.notice(e.message ?? (g ? `Goal (${g.status}): ${g.objective}` : "No goal set for this conversation."));
  },
});

fallback({
  name: "chrono",
  description: "Schedule a message or shell command, once or repeating",
  usage: "/chrono <when> <message|!command> · /chrono list · /chrono cancel <id|all>",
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
    if (args.trim() === "help") { ctx.notice(CHRONO_USAGE); return; }
    const parsed = parseChronoArgs(args);
    if ("error" in parsed) ctx.fail(parsed.error);
    const req = parsed as Exclude<typeof parsed, { error: string }>;
    if (!ctx.convId) ctx.fail("Open a conversation before using /chrono: scheduled messages are sent to it.");
    const convId = ctx.convId!;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const cmd = req.action === "create"
      ? {
        type: "chrono" as const, convId, action: "create" as const, at: isoWithOffset(req.at), timezone: tz,
        ...(req.repeat ? { repeat: req.repeat } : {}),
        ...(req.message !== undefined ? { message: expandMacros(req.message, app.daemon.macroEnvironment.value) } : {}),
        ...(req.command !== undefined ? { command: req.command } : {}),
      }
      : req.action === "cancel"
        ? { type: "chrono" as const, convId, action: "cancel" as const, scheduleId: req.scheduleId }
        : { type: "chrono" as const, convId, action: "list" as const };
    const e = await app.client.request<ChronoResultEvent>(cmd, { accept: (x) => x.type === "chrono_result" });
    ctx.notice(formatChronoResult(e));
  },
});

/** ISO-8601 with the phone's explicit UTC offset (the daemon requires an offset). */
function isoWithOffset(ms: number): string {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const pad = (n: number, w = 2) => String(Math.trunc(Math.abs(n))).padStart(w, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${off >= 0 ? "+" : "-"}${pad(off / 60)}:${pad(off % 60)}`;
}

fallback({
  name: "queue",
  description: "Queue a message or /replay, /compact until idle or after a delay",
  usage: "/queue [conversation|📁 folder|duration] <message>",
  rank: 38,
  getArgs: (app) => ({ "/queue": queueTargetItems({ conversations: app.sidebar.conversations.value, folders: app.sidebar.folders.value }) }),
  // Inside a message, /queue is a delivery modifier.
  isModifier: (text) => text.trim() !== "/queue",
  run(_app, _args, ctx) {
    ctx.notice("Usage: include /queue in a message, or combine it with a compatible command such as /replay or /compact, to run after all conversations and queued turns are idle. Use /queue <conversation-or-folder> to wait for one conversation, or a 📁 folder, instead, or /queue <duration> (such as 30s, 5h, 8h3m1s, or 9d) to send after that delay once this conversation is idle.");
  },
});

fallback({
  name: "reload",
  description: "Reload the conversation from the daemon",
  needsConversation: true,
  rank: 40,
  run(app, _args, ctx) {
    ctx.noArgs();
    app.requestLoad(ctx.requireConversation());
  },
});
