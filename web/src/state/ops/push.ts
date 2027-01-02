/**
 * Messages to the owner while the app is away (docs/PUSH.md): this phone's
 * APNs token goes to the update server on whale, whose sender the daemon runs
 * for each message nobody is there to see. The notification itself is iOS's:
 * it needs no connection, no grace period and no running app.
 *
 * A push also wakes the shell for some seconds, which has a live link ready by
 * the time he taps it. WebKit keeps this page suspended meanwhile.
 */
import { effect, signal } from "@preact/signals";
import { PUSH_SHELL } from "../../bridge/types";
import type { App } from "../app";
import { uuid } from "../../util/id";
import { forgetPushDevice, registerPushDevice } from "./update-server";

export interface PushToken { token: string; environment: string; at: number }

const OFFERED_KEY = "push/offered";

interface PushPayload { convId: string; title: string; body: string }

export function pushPayload(data: unknown): PushPayload | null {
  const d = data as { convId?: unknown; aps?: { alert?: { title?: unknown; body?: unknown } } } | null;
  if (typeof d?.convId !== "string") return null;
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return { convId: d.convId, title: text(d.aps?.alert?.title), body: text(d.aps?.alert?.body) };
}

export class PushLink {
  readonly token = signal<PushToken | null>(null);
  readonly error = signal<string | null>(null);
  /** Whale pushes to this phone: while the app is away the messages are iOS's to show. */
  readonly live = signal(false);
  /** This install's name on whale: one token each. */
  private readonly device = signal<string | null>(null);
  /** The token whale has, "" for none. */
  private told = "";
  private registered = false;
  private telling = false;
  private requested = false;
  private readonly disposers: (() => void)[] = [];

  /** `wanted`: his notifications are on and iOS allows them (null: not known while away). */
  constructor(private readonly app: App, private readonly wanted: () => boolean | null, private readonly show: (push: PushPayload) => void) {}

  async start(): Promise<void> {
    const { bridge, persist, client } = this.app;
    this.disposers.push(
      bridge.on("push.token", (e) => {
        const v = { token: e.token, environment: e.environment, at: Date.now() };
        this.token.value = v;
        this.error.value = null;
        void persist.setJSON("push/token", v);
      }),
      bridge.on("push.error", (e) => { this.error.value = e.error; }),
      bridge.on("push.received", (e) => {
        const push = pushPayload(e.data);
        if (push && this.app.appState.peek() !== "background") this.show(push);
      }),
      effect(() => {
        const wanted = this.wanted();
        const token = this.token.value;
        if (this.device.value && client.status.value === "ready" && wanted !== null) void this.tell(wanted ? token : null);
      }),
    );
    const [token, device] = await Promise.all([
      persist.getJSON<PushToken>("push/token"), persist.getJSON<{ id: string; told: string }>("push/device"),
    ]);
    this.told = device?.told ?? "";
    this.live.value = !!this.told;
    if (token && !this.token.peek()) this.token.value = token;
    this.device.value = device?.id ?? uuid();
  }

  dispose(): void {
    for (const d of this.disposers.splice(0)) d();
  }

  /** Ask iOS for the token, once per launch. */
  async register(): Promise<void> {
    const { bridge } = this.app;
    if (this.requested || !bridge.has("push.register")) return;
    this.requested = true;
    try {
      await bridge.call("push.register");
    } catch (err) {
      this.error.value = err instanceof Error ? err.message : String(err);
    }
  }

  /** A shell that can push turns notifications on by itself, once, and never against his answer to iOS. */
  async offer(authorization: string, turnOn: () => Promise<boolean>): Promise<void> {
    const { bridge, hello, persist } = this.app;
    if (hello.shell.build < PUSH_SHELL || !bridge.has("push.register")) return;
    // iOS asks him only once, however often the app does: until he answers, each launch may.
    if (authorization !== "notDetermined" && await persist.getJSON(OFFERED_KEY)) return;
    await turnOn();
    await persist.setJSON(OFFERED_KEY, true);
  }

  /** Registers once per launch (whale drops a token Apple has retired), and takes it back when he turns notifications off. */
  private async tell(next: PushToken | null): Promise<void> {
    const { bridge, persist } = this.app;
    const token = next?.token ?? "";
    if (this.telling || (token === this.told && (!token || this.registered))) return;
    this.telling = true;
    const device = this.device.peek()!;
    try {
      if (next) await registerPushDevice(bridge, { token, environment: next.environment, device });
      else await forgetPushDevice(bridge, device);
      this.told = token;
      this.registered = !!token;
      this.live.value = !!token;
      await persist.setJSON("push/device", { id: device, told: token });
    } catch (err) {
      bridge.send("shell.log", { level: "warn", message: `push registration failed: ${err instanceof Error ? err.message : String(err)}` });
      return;
    } finally {
      this.telling = false;
    }
    // He may have switched it meanwhile.
    const wanted = this.wanted();
    if (wanted !== null) void this.tell(wanted ? this.token.peek() : null);
  }
}
