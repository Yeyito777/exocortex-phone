/**
 * Scriptable fake daemon on a FakeBridge channel: parses each written command
 * and lets the test answer with events (`reply`) or broadcasts (`push`).
 */
import type { FakeBridge, FakeChannel } from "../src/bridge/fake";
import type { Command, Event } from "../src/daemon/types";

export type Handler = (cmd: Command & { reqId?: string }, d: FakeDaemon) => void;

export class FakeDaemon {
  channel: FakeChannel | null = null;
  readonly received: (Command & { reqId?: string })[] = [];
  readonly handlers = new Map<string, Handler>();
  opens = 0;

  constructor(readonly bridge: FakeBridge, port = 46281) {
    bridge.onChannelOpen = (ch) => {
      if (ch.port !== port) return;
      this.channel = ch;
      this.opens += 1;
      const seen = { n: 0 };
      // Poll writes (FakeBridge records them synchronously in `written`).
      const pump = () => {
        if (ch.closed) return;
        while (seen.n < ch.written.length) {
          const line = ch.written[seen.n++]!;
          const cmd = JSON.parse(line) as Command & { reqId?: string };
          this.received.push(cmd);
          const h = this.handlers.get(cmd.type) ?? DEFAULTS[cmd.type];
          h?.(cmd, this);
        }
        setTimeout(pump, 1);
      };
      pump();
    };
  }

  on(type: string, h: Handler): this {
    this.handlers.set(type, h);
    return this;
  }

  push(...events: Event[]): void {
    this.channel?.push(...events.map((e) => JSON.stringify(e)));
  }

  reply(cmd: { reqId?: string }, event: Event): void {
    this.push({ ...event, ...(cmd.reqId ? { reqId: cmd.reqId } : {}) } as Event);
  }

  types(): string[] {
    return this.received.map((c) => c.type);
  }
}

const DEFAULTS: Record<string, Handler> = {
  ping: (cmd, d) => {
    d.reply(cmd, { type: "pong" });
    if (!(cmd as { updateStatusOnly?: boolean }).updateStatusOnly) {
      d.push({ type: "conversations_list", conversations: [], folders: [] }, { type: "queue_updated", messages: [] });
    }
  },
};

export function summary(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, provider: "anthropic" as const, model: "claude-haiku-5-5", effort: "low" as const, fastMode: false,
    createdAt: 1, updatedAt: 2, messageCount: 2, title: `chat ${id}`, marked: false, pinned: false,
    streaming: false, unread: false, sortOrder: 0, folderId: null, ...extra,
  };
}
