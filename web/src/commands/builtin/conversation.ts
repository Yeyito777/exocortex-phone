/**
 * Conversation commands: /new, /stop, /rename, /replay, /compact, /trim,
 * /instructions, /queue, /reload (PAR-213, 218..221, 225..227, 233, 262,
 * 270..272). /goal, /chrono, /btw and /system open ops panels
 * (ui/ops/commands.tsx). Fallback registrations: a feature module may own one.
 */
import type { TrimMode } from "../../daemon/types";
import type { App } from "../../state/app";
import { markPrefix } from "../../state/sidebar-model";
import { queueTargetItems } from "../queuetargets";
import { registerCommand, type SlashCommand } from "../registry";

const fallback = (cmd: SlashCommand) => registerCommand(cmd, { fallback: true });
const ack = { accept: (e: { type: string }) => e.type === "ack" };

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
  // Through the verified sidebar path (optimistic, rolled back on failure); errors land in the composer.
  async run(app, args, ctx) {
    const id = ctx.requireConversation();
    const raw = args.trim();
    if (!raw) {
      await app.sidebarActions.generateTitle(id, { throws: true });
      ctx.notice("Generating a title…");
      return;
    }
    const prev = app.sidebar.conversations.value.get(id)?.title;
    if (prev === undefined) return ctx.fail("This chat is not in the sidebar yet; try again in a moment.");
    // A rename keeps the chat's emoji mark.
    const mark = markPrefix(prev);
    await app.sidebarActions.renameConversation(id, mark ? `${mark} ${raw}` : raw, { throws: true });
  },
});

/** /replay and /compact: idle unless deferred with /queue (submit.ts routes `/compact /queue …`). */
function turnCommand(name: "replay" | "compact", description: string, rank: number) {
  fallback({
    name,
    description,
    usage: `/${name}`,
    needsConversation: true,
    rank,
    async run(app, _args, ctx) {
      if (ctx.argv.length) ctx.fail(`Usage: /${name}`);
      await app.turns[name](ctx.requireConversation());
    },
  });
}
turnCommand("replay", "Replay now, or combine with /queue [target] to defer", 31);
turnCommand("compact", "Compact now, or combine with /queue [target] to defer", 32);

/** Commands `/queue` may defer: the daemon runs them when the target is idle. */
export const QUEUEABLE = new Set(["/replay", "/compact"]);

/** `/trim` with no arguments: current/max context and the modes (PAR-272). */
export function trimHelpText(app: App, convId: string): string {
  const state = app.transcripts.peek(convId)?.current;
  const g = app.generation.forConversation(convId);
  const ctx = state?.contextTokens;
  const max = app.daemon.providers.value.find((p) => p.id === g.provider)?.models.find((m) => m.id === g.model)?.maxContext;
  return [
    `Current context: ${ctx != null ? ctx.toLocaleString("en-US") : "unknown"} / ${max != null ? max.toLocaleString("en-US") : "unknown"} tokens`,
    "Usage:", "  /trim messages <n>", "  /trim thinking <n>", "  /trim toolresults <n>", "",
    "messages    Removes the oldest history entries first.",
    "thinking    Removes thinking blocks from the oldest assistant turns first.",
    "toolresults Replaces the oldest tool result payloads with placeholders first.",
    ...(g.provider === "anthropic" ? ["", "Claude Code resumes its own session, which keeps trimmed content; /compact shrinks its context."] : []),
  ].join("\n");
}

fallback({
  name: "trim",
  description: "Trim messages, thinking, or toolresults",
  usage: "/trim messages|thinking|toolresults <count>",
  argNames: ["mode", "count"],
  needsConversation: true,
  rank: 33,
  choices: [
    { name: "messages", desc: "Trim oldest history entries first" },
    { name: "thinking", desc: "Strip oldest assistant thinking blocks first" },
    { name: "toolresults", desc: "Strip oldest tool result payloads first" },
  ],
  async run(app, _args, ctx) {
    const id = ctx.requireConversation();
    const [mode, n] = ctx.argv;
    if (!mode) { ctx.notice(trimHelpText(app, id), { title: "Trim" }); return; }
    if (mode !== "messages" && mode !== "thinking" && mode !== "toolresults") ctx.fail(`Unknown trim mode: ${mode}. Usage: /trim messages|thinking|toolresults <count>`);
    if (ctx.argv.length !== 2) ctx.fail("Usage: /trim messages|thinking|toolresults <count>");
    const count = /^\d+$/.test(n!) ? Number(n) : 0;
    if (!Number.isSafeInteger(count) || count <= 0) ctx.fail("Trim count must be a positive integer.");
    await app.turns.trim(id, mode as TrimMode, count);
  },
});

fallback({
  name: "instructions",
  description: "Show, set, or clear instructions",
  usage: "/instructions [text|clear]",
  argNames: ["instructions"],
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
    const id = ctx.convId ?? await app.createConversation(ctx.draftId, { title: "" });
    await app.client.request({ type: "set_system_instructions", convId: id, text }, ack);
    if (ctx.convId) ctx.notice("Instructions set.");
  },
});

fallback({
  name: "queue",
  description: "Queue a message or /replay, /compact until idle or after a delay",
  usage: "/queue [conversation|📁 folder|duration] <message>",
  argNames: ["target"],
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
