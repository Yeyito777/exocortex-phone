/**
 * Turn and queue slash commands (PAR-262, 270–272): /replay, /compact, /trim,
 * /queue. Registered at startup by importing this module (src/main.tsx).
 *
 * `/queue [target] [message]` follows the TUI (`queuetargets.ts`): no target
 * = global idle; a duration (`30s`, `2h 30m`, `9d`) wins over a lookalike
 * title; otherwise the longest matching conversation title/id (newest first)
 * or `📁 <folder>`. `/queue … /replay` and `/queue … /compact` queue the command.
 */
import type { QueueWaitTarget, TrimMode } from "../daemon/types";
import type { App } from "../state/app";
import { ATTACH_ERRORS, resolveText, toImageAttachments } from "../state/attachments";
import { openSheet } from "../ui/overlay/overlay";
import { registerCommand } from "./registry";

// ── /queue targets ──────────────────────────────────────────────────

const DURATION_PART_RE = /\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/iy;

/** shared/src/duration.ts parseDurationMs. */
export function parseDurationMs(value: string): number | null {
  const duration = value.trim();
  if (!duration) return null;
  let total = 0;
  let offset = 0;
  while (offset < duration.length) {
    DURATION_PART_RE.lastIndex = offset;
    const m = DURATION_PART_RE.exec(duration);
    if (!m) return null;
    const unit = m[2]!.toLowerCase();
    total += Number(m[1]) * (unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000);
    if (!Number.isFinite(total)) return null;
    offset = DURATION_PART_RE.lastIndex;
  }
  const ms = Math.round(total);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

interface Candidate { forms: string[]; target: QueueWaitTarget }

function candidates(app: App): Candidate[] {
  const convs = [...app.sidebar.conversations.value.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    .map((c) => {
      const title = c.title?.trim() || "Untitled";
      return { forms: [title, c.id], target: { type: "conversation" as const, convId: c.id, label: title } };
    });
  const folders = [...app.sidebar.folders.value.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .map((f) => {
      const label = f.name.trim() || "Folder";
      return { forms: [`📁 ${label}`, label, f.id], target: { type: "folder" as const, folderId: f.id, label } };
    });
  return [...convs, ...folders];
}

/** Parse `/queue` arguments into a wait target and the remaining message. */
export function parseQueueArgs(app: App, args: string): { target: QueueWaitTarget; rest: string } {
  const text = args.replace(/^\s+/, "");
  if (!text) return { target: { type: "global" }, rest: "" };
  // A duration (one or more whole-duration words) wins over a title that looks like one.
  const words = /\S+/g;
  let delayMs = 0;
  let end = 0;
  const parts: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = words.exec(text)) !== null) {
    if (text.slice(end, m.index).trim()) break;
    const ms = parseDurationMs(m[0]);
    if (ms === null) break;
    delayMs += ms;
    end = m.index + m[0].length;
    parts.push(m[0]);
  }
  if (parts.length && Number.isSafeInteger(delayMs)) {
    return { target: { type: "delay", delayMs, label: parts.join(" ") }, rest: text.slice(end).trim() };
  }
  const lower = text.toLowerCase();
  let best: { target: QueueWaitTarget; length: number } | null = null;
  for (const c of candidates(app)) {
    for (const form of [...c.forms].sort((a, b) => b.length - a.length)) {
      if (!lower.startsWith(form.toLowerCase())) continue;
      if (text.length > form.length && !/\s/.test(text[form.length]!)) continue;
      if (!best || form.length > best.length) best = { target: c.target, length: form.length };
      break;
    }
  }
  if (best) return { target: best.target, rest: text.slice(best.length).trim() };
  return { target: { type: "global" }, rest: text.trim() };
}

const QUEUEABLE = new Set(["/replay", "/compact"]);

async function runQueue(app: App, args: string): Promise<void> {
  const { target, rest } = parseQueueArgs(app, args);
  const draftId = app.currentDraftId();
  const attachments = app.attachments.get(draftId);
  if (QUEUEABLE.has(rest)) {
    if (attachments.length) throw new Error(ATTACH_ERRORS.command);
    await app.queueOps.queueIdle({ text: rest, waitTarget: target, command: { name: rest } });
    return;
  }
  if (!rest && !attachments.length) throw new Error("Nothing to queue.");
  const text = attachments.some((a) => a.kind === "file") ? resolveText(rest, attachments) : rest;
  const images = toImageAttachments(attachments);
  await app.queueOps.queueIdle({ text, waitTarget: target, ...(images.length ? { images } : {}) });
  app.attachments.clear(draftId);
}

/** `/replay /queue …` or `/compact /queue …`: queue the command instead of running it now. */
function queuedVariant(app: App, name: "/replay" | "/compact", args: string): Promise<void> | null {
  const m = /^\/queue(?:\s+([\s\S]*))?$/.exec(args.trim());
  if (!m) return null;
  const { target } = parseQueueArgs(app, m[1] ?? "");
  return app.queueOps.queueIdle({ text: name, waitTarget: target, command: { name } });
}

// ── /trim help ──────────────────────────────────────────────────────

export function trimHelpText(app: App): string {
  const convId = app.ui.openConvId.value;
  const state = convId ? app.transcripts.peek(convId)?.current : undefined;
  const summary = convId ? app.sidebar.conversations.value.get(convId) : undefined;
  const provider = summary?.provider ?? state?.provider;
  const model = summary?.model ?? state?.model;
  const ctx = state?.contextTokens;
  const max = app.daemon.providers.value.find((p) => p.id === provider)?.models.find((m) => m.id === model)?.maxContext;
  return [
    `Current context: ${ctx != null ? ctx.toLocaleString("en-US") : "unknown"} / ${max != null ? max.toLocaleString("en-US") : "unknown"} tokens`,
    "Usage:",
    "  /trim messages <n>",
    "  /trim thinking <n>",
    "  /trim toolresults <n>",
    "",
    "messages    Removes the oldest history entries first.",
    "thinking    Removes thinking blocks from the oldest assistant turns first.",
    "toolresults Replaces the oldest tool result payloads with placeholders first.",
    ...(provider === "anthropic" ? ["", "Claude Code resumes its own session, which keeps trimmed content; /compact shrinks its context."] : []),
  ].join("\n");
}

function showHelp(title: string, text: string): void {
  openSheet(() => <pre class="full-text selectable">{text}</pre>, { title });
}

// ── registration ────────────────────────────────────────────────────

registerCommand({
  name: "replay",
  description: "Re-run the last turn",
  needsConversation: true,
  async run(app, args) {
    const queued = queuedVariant(app, "/replay", args);
    if (queued) return queued;
    if (args.trim()) throw new Error("Usage: /replay");
    await app.turns.replay(app.ui.openConvId.value);
  },
});

registerCommand({
  name: "compact",
  description: "Compact the conversation context now",
  needsConversation: true,
  async run(app, args) {
    const queued = queuedVariant(app, "/compact", args);
    if (queued) return queued;
    if (args.trim()) throw new Error("Usage: /compact");
    await app.turns.compact(app.ui.openConvId.value);
  },
});

registerCommand({
  name: "trim",
  description: "Trim old context from this chat",
  args: "messages|thinking|toolresults <n>",
  needsConversation: true,
  async run(app, args) {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) {
      showHelp("Trim", trimHelpText(app));
      return;
    }
    const mode = parts[0]!.toLowerCase();
    if (mode !== "messages" && mode !== "thinking" && mode !== "toolresults") {
      showHelp("Trim", `${trimHelpText(app)}\n\nUnknown trim mode: ${parts[0]}`);
      return;
    }
    if (parts.length !== 2) {
      showHelp("Trim", trimHelpText(app));
      return;
    }
    const count = /^\d+$/.test(parts[1]!) ? Number(parts[1]) : NaN;
    if (!Number.isSafeInteger(count) || count <= 0) throw new Error("Trim count must be a positive integer.");
    await app.turns.trim(app.ui.openConvId.value, mode as TrimMode, count);
  },
});

registerCommand({
  name: "queue",
  description: "Send when idle, after a chat/📁 folder, or after a delay",
  args: "[30s|2h 30m|<chat>|📁 <folder>] <message>",
  run: runQueue,
});
