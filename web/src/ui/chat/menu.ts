/**
 * Chat overflow menu extension point. Feature modules add actions with
 *
 *   registerChatMenuActions("my-feature", (app, convId) => [{ label, run }]);
 *
 * They appear after the built-in actions of the conversation menu
 * (ChatScreen), in registration order.
 */
import type { App } from "../../state/app";
import type { SheetAction } from "../overlay/overlay";

export type ChatMenuProvider = (app: App, convId: string) => SheetAction[];

const providers = new Map<string, ChatMenuProvider>();

export function registerChatMenuActions(id: string, provider: ChatMenuProvider): void {
  providers.set(id, provider);
}

export function chatMenuActions(app: App, convId: string): SheetAction[] {
  const out: SheetAction[] = [];
  for (const p of providers.values()) {
    try { out.push(...p(app, convId)); } catch { /* a broken provider never hides the menu */ }
  }
  return out;
}
