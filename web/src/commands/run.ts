/**
 * Running a command: its `CommandContext` (guards, notices) and local result
 * notices (PAR-206). A notice goes into the open transcript as a local system
 * row (or the live turn's tail); a draft without a transcript shows it in the
 * new-chat view. Long results also open the full reader.
 */
import type { App } from "../state/app";
import type { CommandScope } from "./env";
import type { CommandContext, SlashCommand } from "./registry";

export class CommandError extends Error {
  override name = "CommandError";
}

type ReaderPresenter = (title: string, text: string) => void;
let presentReader: ReaderPresenter | null = null;

/** The UI installs the full-text reader (sheet) at startup. */
export function setReaderPresenter(f: ReaderPresenter | null): void {
  presentReader = f;
}

const READER_LINES = 12;
let noticeSeq = 0;

export function showNotice(
  app: App,
  scope: CommandScope,
  text: string,
  opts: { level?: "info" | "warning" | "error"; reader?: boolean; title?: string } = {},
): void {
  const level = opts.level ?? "info";
  const long = opts.reader ?? text.split("\n").length > READER_LINES;
  const store = scope.convId ? app.transcripts.peek(scope.convId) : undefined;
  if (opts.reader && presentReader) {
    // Reference output (/help, /system, /model listings) reads best in the full reader only.
  } else if (store && scope.convId) {
    // Negative stream sequence: local and unique, so repeated results never dedupe.
    store.dispatch({
      type: "system_message", convId: scope.convId, streamSeq: -(++noticeSeq), text,
      ...(level !== "info" ? { color: level } : {}),
    });
  } else if (!(long && presentReader)) {
    // A draft has no transcript: short results show above the composer, long ones only in the reader.
    app.composer.addNotice(scope.draftId, text, level);
  }
  if (long && presentReader) presentReader(opts.title ?? "Result", text);
}

export function makeContext(app: App, scope: CommandScope, name: string, args: string): CommandContext {
  const argv = args.split(/\s+/).filter(Boolean);
  const fail = (message: string): never => { throw new CommandError(message); };
  return {
    name,
    argv,
    convId: scope.convId,
    draftId: scope.draftId,
    notice: (text, opts) => showNotice(app, scope, text, opts),
    fail,
    noArgs() {
      if (argv.length) fail(`Usage: ${name}`);
    },
    requireConversation() {
      const id = scope.convId;
      if (!id) return fail(`${name} needs an existing conversation.`);
      const store = app.transcripts.peek(id);
      if (store && !store.current.loaded && store.loading.peek()) {
        fail("This conversation is still syncing. Try again in a moment.");
      }
      return id;
    },
    requireIdle() {
      if (scope.convId && app.isStreaming(scope.convId)) fail(`Stop generation before using ${name}.`);
    },
  };
}

export async function runCommand(app: App, scope: CommandScope, command: SlashCommand, args: string): Promise<void> {
  const name = `/${command.name}`;
  const ctx = makeContext(app, scope, name, args);
  if (command.needsConversation) ctx.requireConversation();
  await command.run(app, args, ctx);
}
