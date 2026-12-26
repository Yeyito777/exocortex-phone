/**
 * Whether the owner is at this phone, for the daemon (Exocortex
 * docs/owner-chat.md "Presence and push", TUI presence.ts): a message the
 * agent sends him (send_user_message) goes to his phone through the daemon's
 * push command (a Discord DM) only while no client says he is present.
 *
 * The phone says it is present (`focused: true`) only while the app is in the
 * foreground AND it posts its own notifications (Settings → Notifications on):
 * then a sent message reaches him in the app, on screen or as the app's own
 * banner, and the Discord DM would be a duplicate. In the background, inactive,
 * or with notifications off it says `focused: false`, so the push still goes
 * out. A wrong guess costs a duplicate, never a missed message: the daemon also
 * drops presence 10 minutes after the last touch and forgets a client that
 * disconnects.
 *
 * Sent on connect (the daemon forgets on disconnect), on every change, and on
 * input at most once a minute; only to daemons that offer send_user_message.
 */
import { effect } from "@preact/signals";
import { SEND_USER_MESSAGE_TOOL, type ClientPresenceCommand } from "../daemon/types";
import type { App } from "./app";

/** Input refreshes the daemon's copy at most this often (its away window is minutes). */
export const PRESENCE_INPUT_REFRESH_MS = 60_000;

export class PresenceTracker {
  private announced = false;
  private focused = false;
  private lastInputAt = Date.now();
  private lastSentAt = 0;
  private lastSentFocused: boolean | undefined = undefined;

  constructor(
    private readonly send: (command: ClientPresenceCommand) => void,
    private readonly supported: () => boolean,
  ) {}

  /** A touch or a key. */
  input(now = Date.now()): void {
    this.lastInputAt = now;
    if (this.focused && now - this.lastSentAt >= PRESENCE_INPUT_REFRESH_MS) this.flush(now);
  }

  /** Foreground with notifications on, or not. */
  focus(focused: boolean, now = Date.now()): void {
    this.focused = focused;
    if (focused) this.lastInputAt = now;
    if (focused !== this.lastSentFocused) this.flush(now);
  }

  /** Cached tools do not establish support on the next channel. */
  disconnected(): void {
    this.announced = false;
  }

  /** After a (re)connect: the daemon forgot this client's presence. */
  connected(now = Date.now()): void {
    this.announced = true;
    this.lastSentFocused = undefined;
    this.flush(now);
  }

  private flush(now: number): void {
    if (!this.announced || !this.supported()) return;
    this.lastSentAt = now;
    this.lastSentFocused = this.focused;
    this.send({ type: "client_presence", focused: this.focused, lastInputAt: this.lastInputAt });
  }
}

/** Wire the tracker to the app: foreground + notifications, touches and typing, (re)connects. */
export function startPresence(app: App): { tracker: PresenceTracker; dispose: () => void } {
  const tracker = new PresenceTracker(
    // tools_available may arrive in the same batch as pong, before ready.
    (command) => { app.client.send(command); },
    () => app.daemon.tools.peek().has(SEND_USER_MESSAGE_TOOL),
  );
  const disposers = [
    app.client.status.subscribe((s) => { if (s === "offline" || s === "connecting") tracker.disconnected(); }),
    effect(() => {
      const present = app.appState.value === "active" && app.settings.value.value.notifyOnComplete && app.ops.notify.authorized;
      tracker.focus(present);
    }),
    app.ui.touching.subscribe((down) => { if (down) tracker.input(); }),
  ];
  return { tracker, dispose: () => { for (const d of disposers) d(); } };
}
