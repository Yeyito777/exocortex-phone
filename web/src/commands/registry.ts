/**
 * Slash commands typed in the composer (`/name args`). To add one, append a
 * `SlashCommand` to COMMANDS (or call `registerCommand` from a feature module).
 * `run` gets the App, so it can use any action/store; throw to show an error
 * and restore the draft.
 */
import type { App } from "../state/app";
import { isThemeName, THEMES } from "../theme/themes";

export interface SlashCommand {
  /** Without the leading slash. */
  name: string;
  description: string;
  /** Optional argument hint shown in suggestions, e.g. "<name>". */
  args?: string;
  /** Available only with an open conversation. */
  needsConversation?: boolean;
  run(app: App, args: string): void | Promise<void>;
}

const COMMANDS: SlashCommand[] = [
  {
    name: "new",
    description: "Start a new chat (in the current chat's folder)",
    run(app) {
      const open = app.ui.openConvId.value;
      const folderId = open ? app.sidebar.conversations.value.get(open)?.folderId ?? null : app.ui.newChatFolderId.value;
      app.openConversation(null, { folderId });
    },
  },
  {
    name: "stop",
    description: "Stop the running turn",
    needsConversation: true,
    async run(app) {
      const id = app.ui.openConvId.value;
      if (id) await app.abort(id);
    },
  },
  {
    name: "rename",
    description: "Rename this chat",
    args: "<title>",
    needsConversation: true,
    async run(app, args) {
      const id = app.ui.openConvId.value;
      if (!id || !args.trim()) throw new Error("Usage: /rename <title>");
      await app.client.request({ type: "rename_conversation", convId: id, title: args.trim() }, { accept: (e) => e.type === "ack" });
    },
  },
  {
    name: "theme",
    description: "Switch theme",
    args: Object.keys(THEMES).join("|"),
    run(app, args) {
      const name = args.trim().toLowerCase();
      if (!isThemeName(name)) throw new Error(`Unknown theme. Try: ${Object.keys(THEMES).join(", ")}`);
      app.settings.update({ theme: name });
    },
  },
  {
    name: "reload",
    description: "Reload the conversation from the daemon",
    needsConversation: true,
    run(app) {
      const id = app.ui.openConvId.value;
      if (id) app.requestLoad(id);
    },
  },
];

export function registerCommand(cmd: SlashCommand): void {
  const i = COMMANDS.findIndex((c) => c.name === cmd.name);
  if (i >= 0) COMMANDS[i] = cmd;
  else COMMANDS.push(cmd);
}

export function listCommands(): readonly SlashCommand[] {
  return COMMANDS;
}

/** Match `/name args` against registered commands (exact name). */
export function findCommand(text: string): { command: SlashCommand; args: string } | null {
  const m = /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  const command = COMMANDS.find((c) => c.name === m[1]!.toLowerCase());
  return command ? { command, args: m[2] ?? "" } : null;
}

/** Suggestions for a partially typed `/na…` token. */
export function suggestCommands(text: string, hasConversation: boolean): SlashCommand[] {
  const m = /^\/([\w-]*)$/.exec(text);
  if (!m) return [];
  const prefix = m[1]!.toLowerCase();
  return COMMANDS.filter((c) => c.name.startsWith(prefix) && (!c.needsConversation || hasConversation));
}
