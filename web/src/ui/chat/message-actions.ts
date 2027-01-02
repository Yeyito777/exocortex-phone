/**
 * Message action menu (PAR-142, PAR-335). Extension point for other features
 * (e.g. "Edit / rewind"):
 *
 *   registerMessageAction({ id: "rewind", label: "Edit / rewind", order: 20,
 *     when: (m) => m.kind === "user", run: (m, ctx) => … });
 *
 * Built-ins: Copy message (10), Share (30), Read in full (40).
 */
import type { VNode } from "preact";
import type { App } from "../../state/app";
import type { Msg } from "../../state/transcript/model";
import type { TranscriptStore } from "../../state/transcripts";
import { openActionSheet, type SheetAction } from "../overlay/overlay";

export interface MessageActionContext {
  app: App;
  store: TranscriptStore;
  convId: string;
}

export interface MessageAction {
  id: string;
  label: string;
  order: number;
  icon?: VNode;
  destructive?: boolean;
  when?(msg: Msg, ctx: MessageActionContext): boolean;
  run(msg: Msg, ctx: MessageActionContext): void | Promise<void>;
}

const actions: MessageAction[] = [];

export function registerMessageAction(a: MessageAction): void {
  const i = actions.findIndex((x) => x.id === a.id);
  if (i >= 0) actions[i] = a;
  else actions.push(a);
  actions.sort((x, y) => x.order - y.order);
}

export function messageActions(msg: Msg, ctx: MessageActionContext): MessageAction[] {
  return actions.filter((a) => !a.when || a.when(msg, ctx));
}

export function openMessageActions(msg: Msg, ctx: MessageActionContext, title?: string, extra: SheetAction[] = [], message?: string): void {
  const list = messageActions(msg, ctx);
  if (!list.length && !extra.length) return;
  ctx.app.haptic("medium", 0.9);
  const mapped: SheetAction[] = list.map((a) => ({ label: a.label, ...(a.icon ? { icon: a.icon } : {}), ...(a.destructive ? { destructive: true } : {}), run: () => a.run(msg, ctx) }));
  // Copy first, then the feature actions (e.g. "Edit sent message…"), then Share / Read.
  openActionSheet({ ...(title ? { title } : {}), ...(message ? { message } : {}), actions: [...mapped.slice(0, 1), ...extra, ...mapped.slice(1)] });
}
