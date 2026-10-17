/**
 * The composer submission pipeline (TUI `handleSubmit` + the old app's
 * PromptCommandDispatcher):
 *
 *   `//` escape → slash shorthands → command (explicit Run) or rejection
 *   → inline modifiers (validated together) → global-idle /queue
 *   → macro expansion → new chat / send / queue (PAR-185, 199..209).
 *
 * Errors land in the originating draft's composer error label and keep (or
 * restore) the typed text. Unknown commands are never sent to the model.
 */
import type { ImageAttachment, QueueTiming, QueueWaitTarget } from "../daemon/types";
import type { App, SendOrigin } from "../state/app";
import { newConversationId, uuid } from "../util/id";
import { QUEUEABLE } from "./builtin/conversation";
import { NOT_ON_PHONE } from "./builtin/info";
import { slashEnv, type CommandScope } from "./env";
import { INLINE_COMMANDS, parseInline } from "./inline";
import { expandMacros } from "./macros";
import { modelInfo } from "../state/models";
import { getCommand } from "./registry";
import { CommandError, runCommand, showNotice } from "./run";
import { invocation, resolveShorthands, unescapeLiteral } from "./syntax";

export interface SubmitOptions {
  timing?: QueueTiming;
  images?: ImageAttachment[];
  /** Attachments of any kind in the draft (commands cannot carry them). */
  attachmentCount?: number;
  /** Image attachments (checked against the model's vision support, PAR-193). */
  imageCount?: number;
  /**
   * Override the final delivery (new chat / send / queue), e.g. to add
   * attachments. `origin` carries the draft id and the text to restore on failure.
   */
  deliver?: (convId: string | null, body: string, timing: QueueTiming | undefined, images: ImageAttachment[] | undefined, origin: SendOrigin) => Promise<boolean>;
}

const INLINE_NAMES = new Set(INLINE_COMMANDS.map((c) => c.name));

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function submitPrompt(app: App, text: string, opts: SubmitOptions = {}): Promise<boolean> {
  const scope: CommandScope = { convId: app.ui.openConvId.value, draftId: app.currentDraftId() };
  const images = opts.images?.length ? opts.images : undefined;
  const hasAttachments = !!images || (opts.attachmentCount ?? 0) > 0;
  if (!text.trim() && !hasAttachments) return false;
  app.composer.setError(scope.draftId, null);
  app.composer.dismissNotice(scope.draftId);
  const fail = (message: string): false => {
    app.composer.setError(scope.draftId, message);
    app.haptic("rigid");
    return false;
  };

  // `//` sends one literal slash and skips commands, modifiers and macros.
  const literal = unescapeLiteral(text);
  if (literal !== null) return deliver(app, scope, literal.trim(), text, opts);

  const env = slashEnv(app, scope);
  const resolved = resolveShorthands(env, text.trim());
  const inv = invocation(resolved, env.macros);
  if (inv) {
    const command = getCommand(inv.name);
    // `/compact /queue 5m`: a queueable command deferred by /queue goes through the modifier path.
    const deferred = QUEUEABLE.has(inv.name) && /(?:^|\s)\/queue(?:\s|$)/.test(resolved);
    if (command && !deferred && !command.isModifier?.(resolved)) {
      if (hasAttachments && command.name !== "queue") return fail("Slash commands cannot carry attachments. Remove them or send a regular message.");
      app.drafts.clear(scope.draftId);
      app.composer.setSubmitting(scope.draftId, true);
      try {
        await runCommand(app, scope, command, inv.args);
        return true;
      } catch (err) {
        restore(app, scope.draftId, text);
        return fail(errorText(err));
      } finally {
        app.composer.setSubmitting(scope.draftId, false);
      }
    }
    if (!command && !INLINE_NAMES.has(inv.name)) {
      return fail(NOT_ON_PHONE[inv.name] ?? `${inv.name} isn't supported on phone yet. Use /help for supported commands, or start with // to send a literal slash.`);
    }
  }

  // Inline modifiers: all valid or nothing changes (the text stays for fixing).
  const g = app.generation.complete(scope.convId, scope.draftId);
  const inline = parseInline(resolved, {
    providers: app.daemon.providers.value,
    generation: g,
    convId: scope.convId,
    streaming: app.isStreaming(scope.convId),
    queueTargets: { conversations: app.sidebar.conversations.value, folders: app.sidebar.folders.value },
  });
  if (inline.error) return fail(inline.error);

  // `/replay /queue 5m`: defer a compatible command to the daemon's queue.
  const primary = inline.text.trim();
  const primaryName = /^\S+/.exec(primary)?.[0] ?? "";
  if (inline.queue && QUEUEABLE.has(primaryName) && primary === primaryName) {
    if (!scope.convId) return fail(`${primaryName} needs an existing conversation.`);
    if (opts.attachmentCount || images) return fail("Slash commands cannot carry attachments. Remove them or send a regular message.");
    return queueGlobalIdle(app, scope, primary, text, inline.queue, undefined, { name: primaryName });
  }

  // Images need a vision-capable model (after any /model modifier).
  const target = inline.selection ?? g;
  if ((opts.imageCount ?? images?.length ?? 0) > 0 && modelInfo(app.daemon.providers.value, target.provider, target.model)?.supportsImages === false) {
    return fail(`Image inputs are not supported by ${target.provider}/${target.model}. Remove the attachment or switch to a vision-capable model.`);
  }

  if (inline.selection) {
    try {
      if (scope.convId) await app.generation.applyToConversation(scope.convId, inline.selection);
      else app.generation.patchDraftConfig(scope.draftId, inline.modelChanged
        ? { provider: inline.selection.provider, model: inline.selection.model, effort: inline.selection.effort, fastMode: inline.selection.fastMode }
        : { ...(inline.efforts.length ? { effort: inline.selection.effort } : {}), ...(inline.fastModes.length ? { fastMode: inline.selection.fastMode } : {}) });
    } catch (err) {
      return fail(errorText(err));
    }
    for (const n of inline.notices) showNotice(app, scope, n);
  }

  let body = inline.text.trim();
  if (inline.queue) {
    if (!body && !hasAttachments) {
      app.drafts.clear(scope.draftId);
      showNotice(app, scope, "Nothing to queue.", { level: "warning" });
      return false;
    }
    return queueGlobalIdle(app, scope, expandMacros(body, app.daemon.macroEnvironment.value), text, inline.queue, images);
  }
  if (!body && !hasAttachments) {
    // Only modifiers: settings changed, nothing to send.
    app.drafts.clear(scope.draftId);
    return true;
  }
  body = expandMacros(body, app.daemon.macroEnvironment.value);
  return deliver(app, scope, body, text, opts);
}

function restore(app: App, draftId: string, text: string): void {
  const cur = app.drafts.get(draftId);
  if (!cur) app.drafts.set(draftId, text);
  else if (cur !== text) app.drafts.set(draftId, `${text}\n${cur}`);
}

/** New chat, direct send, or (while streaming) a timed queue entry. */
async function deliver(app: App, scope: CommandScope, body: string, original: string, opts: SubmitOptions): Promise<boolean> {
  const images = opts.images?.length ? opts.images : undefined;
  const send: SendOrigin = { restoreText: original, draftId: scope.draftId };
  if (opts.deliver) return opts.deliver(scope.convId, body, opts.timing, images, send);
  if (!scope.convId) return app.newConversation(body, app.ui.newChatFolderId.value, images, send);
  if (app.isStreaming(scope.convId)) return app.queueMessage(scope.convId, body, opts.timing ?? "message-end", images, send);
  return app.sendMessage(scope.convId, body, images, send);
}

/** `/queue [target]`: the daemon-owned idle queue (TUI `enqueueGlobalIdleMessage`). */
async function queueGlobalIdle(
  app: App, scope: CommandScope, text: string, original: string, waitTarget: QueueWaitTarget,
  images?: ImageAttachment[], command?: { name: string },
): Promise<boolean> {
  const newChat = !scope.convId;
  const convId = scope.convId ?? newConversationId();
  const queueId = uuid().toLowerCase();
  const folderId = app.ui.newChatFolderId.value;
  const overrides = newChat ? app.generation.wireOverrides(scope.draftId) : {};
  app.sidebar.addOptimisticQueue({
    id: queueId, convId, text, timing: "message-end", source: "global-idle", createdAt: Date.now(),
    target: newChat ? "new-conversation" : "conversation", waitTarget,
    ...(command ? { command } : {}), ...(images ? { images } : {}),
  });
  app.drafts.clear(scope.draftId);
  app.haptic("light");
  try {
    await app.client.request({
      type: "queue_message", queueId, convId, text, timing: "message-end", source: "global-idle",
      target: newChat ? "new-conversation" : "conversation", waitTarget,
      ...(newChat ? { folderId, ...overrides } : {}),
      ...(command ? { command } : {}), ...(images ? { images } : {}),
    }, { accept: (e) => e.type === "ack" });
    if (newChat) app.generation.setDraftConfig(scope.draftId, {});
    showNotice(app, scope, `Queued: ${waitTarget.type === "global" ? "after all conversations are idle" : waitTarget.type === "delay" ? `in ${waitTarget.label}` : `after ${waitTarget.label}`}`);
    return true;
  } catch (err) {
    app.sidebar.removeQueued(queueId);
    restore(app, scope.draftId, original);
    app.composer.setError(scope.draftId, `Not queued: ${errorText(err)}`);
    return false;
  }
}

export { CommandError };
