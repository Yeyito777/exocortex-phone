import { BaseBridge } from "./base";
import type { BridgeEvent, Hello, SSHState, UpdateStatus } from "./types";
import { V1_METHODS } from "./methods";

/** Server side of one fake channel, handed to `FakeBridge.onChannelOpen`. */
export interface FakeChannel {
  readonly channelId: string;
  readonly port: number;
  /** Lines the web app wrote (without "\n"). */
  readonly written: string[];
  /** Deliver lines to the web app (as `channel.lines`). */
  push(...lines: string[]): void;
  /** Close from the remote side (emits `channel.closed`). */
  close(error?: string): void;
  closed: boolean;
}

export interface FakeBridgeOptions {
  hello?: Partial<Hello>;
  /** Deliver events synchronously instead of on a microtask (tests usually want async, like native). */
  sync?: boolean;
}

/**
 * In-memory bridge for unit tests and fixture replays. Storage is a Map,
 * channels are wired to `onChannelOpen`, every call is recorded in `calls`.
 */
export class FakeBridge extends BaseBridge {
  readonly kind = "fake" as const;
  readonly storage = new Map<string, string>();
  readonly calls: { method: string; params: unknown }[] = [];
  readonly channels = new Map<string, FakeChannel>();
  ssh: SSHState = { state: "connected", attempt: 0, host: "fake", hostKeyFingerprint: "SHA256:fake", connectedAt: Date.now() };
  updates: UpdateStatus = { current: { version: "fake", source: "embedded" }, state: "idle", shellBuild: 100 };
  /** Called when the app opens a channel; attach a fake daemon here. */
  onChannelOpen: (channel: FakeChannel) => void = () => {};
  /** Override any method; return undefined to fall through to the default. */
  handlers: Record<string, (params: any) => unknown> = {};
  private nextChannel = 1;
  private readonly helloOverride: Partial<Hello>;
  private readonly sync: boolean;

  constructor(options: FakeBridgeOptions = {}) {
    super();
    this.helloOverride = options.hello ?? {};
    this.sync = options.sync ?? false;
  }

  protected install(): void {}

  /** Push native events to the app, preserving order. */
  emit(...events: (BridgeEvent | ({ type: string } & Record<string, unknown>))[]): void {
    if (this.sync) this.dispatch(events);
    else queueMicrotask(() => this.dispatch(events));
  }

  setSSH(state: Partial<SSHState>): void {
    this.ssh = { ...this.ssh, ...state };
    this.emit({ type: "ssh.state", ...this.ssh });
  }

  /** Simulate an SSH drop: every channel closes, state → waiting. */
  dropSSH(error = "connection lost"): void {
    for (const ch of this.channels.values()) ch.close(error);
    this.setSSH({ state: "waiting", error, connectedAt: undefined });
  }

  protected async invoke(method: string, params: unknown): Promise<unknown> {
    this.calls.push({ method, params });
    const custom = this.handlers[method];
    if (custom) {
      const out = await custom(params);
      if (out !== undefined) return out;
    }
    const p = (params ?? {}) as Record<string, any>;
    switch (method) {
      case "shell.hello":
        return {
          bridgeVersion: 1,
          shell: { version: "1.0", build: 100 },
          bundle: { version: "fake", source: "embedded", firstBoot: false },
          methods: [...V1_METHODS],
          device: { model: "iPhone14,5", systemVersion: "18.0" },
          appState: "active",
          launch: {},
          ...this.helloOverride,
        } satisfies Hello;
      case "ssh.status":
      case "ssh.connect":
        return this.ssh;
      case "channel.open": {
        if (this.ssh.state !== "connected") throw "not_connected: ssh is " + this.ssh.state;
        const channelId = `ch${this.nextChannel++}`;
        const bridge = this;
        const ch: FakeChannel = {
          channelId,
          port: p.port,
          written: [],
          closed: false,
          push: (...lines) => { if (!ch.closed) bridge.emit({ type: "channel.lines", channelId, lines }); },
          close: (error) => {
            if (ch.closed) return;
            ch.closed = true;
            bridge.channels.delete(channelId);
            bridge.emit(error === undefined ? { type: "channel.closed", channelId } : { type: "channel.closed", channelId, error });
          },
        };
        this.channels.set(channelId, ch);
        this.onChannelOpen(ch);
        return { channelId };
      }
      case "channel.write": {
        const ch = this.channels.get(p.channelId);
        if (!ch || ch.closed) throw "not_connected: channel closed";
        const text = String(p.data);
        for (const line of text.split("\n")) if (line) ch.written.push(line);
        return null;
      }
      case "channel.close":
        this.channels.get(p.channelId)?.close();
        return null;
      case "identity.get":
        return { publicKey: "ssh-ed25519 AAAAFAKE exocortex-ios", fingerprint: "SHA256:fakefingerprint" };
      case "storage.get":
        return this.storage.get(p.key) ?? null;
      case "storage.getMany":
        return Object.fromEntries((p.keys as string[]).map((k) => [k, this.storage.get(k) ?? null]));
      case "storage.set":
        this.storage.set(p.key, p.value);
        return null;
      case "storage.setMany":
        for (const [k, v] of Object.entries(p.entries as Record<string, string>)) this.storage.set(k, v);
        return null;
      case "storage.remove":
        this.storage.delete(p.key);
        return null;
      case "storage.list":
        return { keys: [...this.storage.keys()].filter((k) => k.startsWith(p.prefix)).sort() };
      case "storage.removePrefix":
        for (const k of [...this.storage.keys()]) if (k.startsWith(p.prefix)) this.storage.delete(k);
        return null;
      case "updates.status":
      case "updates.check":
        return this.updates;
      case "shell.getState":
        return {
          appState: "active",
          network: { status: "satisfied", expensive: false, constrained: false },
          keyboard: { visible: false, height: 0, duration: 0.25, curve: "ease" },
        };
      case "notifications.status":
      case "notifications.request":
        return { authorization: "authorized" };
      case "shell.openURL":
        return { opened: true };
      case "clipboard.readText":
        return null;
      default:
        if (V1_METHODS.includes(method)) return null;
        throw `unknown_method: ${method}`;
    }
  }
}
