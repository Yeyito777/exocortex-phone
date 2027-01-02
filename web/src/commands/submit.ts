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
import type { ImageAttachment, QueuedCommandInvocation, QueueTiming, QueueWaitTarget, MessageQuote } from "../daemon/types";
import type { App, SendOrigin } from "../state/app";
import { QUEUEABLE } from "./builtin/conversation";
import { NOT_ON_PHONE } from "./builtin/info";
import { slashEnv, type CommandScope } from "./env";
import { INLINE_COMMANDS, parseInline } from "./inline";
import { expandMacros } from "./macros";
import { ATTACH_ERRORS, textOverBudget, type VoiceItem } from "../state/attachments";
import { modelInfo, type Generation } from "../state/models";
import { getCommand } from "./registry";
import { runCommand, showNotice } from "./run";
import { invocation, resolveShorthands, unescapeLiteral } from "./syntax";

export interface SubmitOptions {
  timing?: QueueTiming;
  images?: ImageAttachment[];
  /** Attachments of any kind (commands cannot carry them); default: the draft's. */
  attachmentCount?: number;
  /** Image attachments (checked against the model's vision support, PAR-193); default: the draft's. */
  imageCount?: number;
}

/** What the pipeline hands to `App.deliver` (which adds the draft's attachments). */
export interface Delivery {
  convId: string | null;
  body: string;
  timing?: QueueTiming;
  images?: ImageAttachment[];
  /** A voice message: sent alone, whatever the draft holds stays there. */
  voice?: VoiceItem;
  /** Draft id and the typed text to restore on failure. */
  origin: SendOrigin;
  /** `/queue [target]`: the daemon's idle queue instead of a send. */
  idle?: { waitTarget: QueueWaitTarget; command?: QueuedCommandInvocation };
  /** The chat message it replies to (captured from the reply bar at submit). */
  reply?: MessageQuote;
}

const INLINE_NAMES = new Set(INLINE_COMMANDS.map((c) => c.name));

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function submitPrompt(app: App, text: string, opts: SubmitOptions = {}): Promise<boolean> {
  const scope: CommandScope = { convId: app.ui.openConvId.value, draftId: app.currentDraftId() };
  const images = opts.images?.length ? opts.images : undefined;
  const draftAttachments = app.attachments.get(scope.draftId);
  const attachmentCount = opts.attachmentCount ?? draftAttachments.length;
  const imageCount = opts.imageCount ?? draftAttachments.filter((a) => a.kind === "image").length + (images?.length ?? 0);
  const hasAttachments = !!images || attachmentCount > 0;
  if (!text.trim() && !hasAttachments) return false;
  app.composer.setError(scope.draftId, null);
  app.composer.dismissNotice(scope.draftId);
  const fail = (message: string): false => {
    app.composer.setError(scope.draftId, message);
    app.haptic("rigid");
    return false;
  };

  if (textOverBudget(text)) return fail(ATTACH_ERRORS.budget);

  const deliver = (body: string, route: Pick<Delivery, "timing" | "idle">, prepare?: () => Promise<boolean>) => app.deliver({
    convId: scope.convId, body, origin: { restoreText: text, draftId: scope.draftId },
    ...route, ...(images ? { images } : {}),
  }, prepare);

  const acceptsImages = ({ provider, model }: Generation): boolean => {
    if (!imageCount || modelInfo(app.daemon.providers.value, provider, model)?.supportsImages !== false) return true;
    return fail(`Image inputs are not supported by ${provider}/${model}. Remove the attachment or switch to a vision-capable model.`);
  };

  // `//` sends one literal slash and skips commands, modifiers and macros.
  const literal = unescapeLiteral(text);
  if (literal !== null) {
    if (!acceptsImages(app.generation.complete(scope.convId, scope.draftId))) return false;
    return deliver(literal.trim(), { timing: opts.timing });
  }

  const env = slashEnv(app, scope);
  const queueTargetLengths: number[] = [];
  const resolved = resolveShorthands(env, text.trim(), queueTargetLengths);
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
        app.restoreDraft(scope.draftId, text);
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
    queueTargetLengths,
  });
  if (inline.error) return fail(inline.error);

  // `/replay /queue 5m`: defer a compatible command to the daemon's queue.
  const primary = inline.text.trim();
  const primaryName = /^\S+/.exec(primary)?.[0] ?? "";
  if (inline.queue && QUEUEABLE.has(primaryName) && primary === primaryName) {
    if (!scope.convId) return fail(`${primaryName} needs an existing conversation.`);
    if (hasAttachments) return fail("Slash commands cannot carry attachments. Remove them or send a regular message.");
    return deliver(primary, { idle: { waitTarget: inline.queue, command: { name: primaryName } } });
  }

  // Images need a vision-capable model (after any /model modifier).
  if (!acceptsImages(inline.selection ?? g)) return false;

  const body = expandMacros(primary, app.daemon.macroEnvironment.value);
  if (body !== text && textOverBudget(body)) return fail(ATTACH_ERRORS.budget);

  const selection = inline.selection;
  const convId = scope.convId;
  const prepare = selection && convId ? async () => {
    try {
      await app.generation.applyToConversation(convId, selection);
    } catch (err) {
      return fail(errorText(err));
    }
    for (const n of inline.notices) showNotice(app, scope, n);
    return true;
  } : undefined;
  if (selection && !convId) {
    app.generation.patchDraftConfig(scope.draftId, inline.modelChanged
      ? { provider: selection.provider, model: selection.model, effort: selection.effort, fastMode: selection.fastMode }
      : { ...(inline.efforts.length ? { effort: selection.effort } : {}), ...(inline.fastModes.length ? { fastMode: selection.fastMode } : {}) });
    for (const n of inline.notices) showNotice(app, scope, n);
  }

  if (!primary && !hasAttachments) {
    // Consume only this invocation. He can edit the next draft during a settings request.
    app.drafts.clear(scope.draftId);
    if (prepare && !await prepare()) {
      app.restoreDraft(scope.draftId, text);
      return false;
    }
    if (inline.queue) {
      showNotice(app, scope, "Nothing to queue.", { level: "warning" });
      return false;
    }
    return true;
  }
  return deliver(body, inline.queue ? { idle: { waitTarget: inline.queue } } : { timing: opts.timing }, prepare);
}
