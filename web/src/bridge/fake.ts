import { BaseBridge } from "./base";
import type { BridgeEvent, Hello, MediaFile, Recording, SSHState, UpdateStatus } from "./types";
import { V1_METHODS } from "./methods";
import { LANE_PORT } from "../daemon/lane";

/** Server side of one fake channel, handed to `FakeBridge.onChannelOpen`. */
export interface FakeChannel {
  readonly channelId: string;
  readonly port: number;
  /** Lines the web app wrote (without "\n"). */
  readonly written: string[];
  /** Deliver lines to the web app (as `channel.lines`). */
  push(...lines: string[]): void;
  /**
   * Deliver raw inbound bytes the way the native shell frames them
   * (ios LineFramer): split on "\n", the unterminated rest held for the next
   * chunk, each whole line decoded as UTF-8.
   */
  pushBytes(chunk: Uint8Array | string): void;
  /** Close from the remote side (emits `channel.closed`); like the shell, held unterminated bytes go first as a last line. */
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
  /** Fake recorder: finished recordings (kept until audio.delete) and the live one. */
  readonly recordings = new Map<string, { recording: Recording; base64: string }>();
  recordingId: string | null = null;
  audioPermission: "undetermined" | "denied" | "granted" = "granted";
  /** Files returned by media.pickPhotos / takePhoto / pickDocuments / clipboardImage. */
  mediaFiles: Partial<Record<"media.pickPhotos" | "media.takePhoto" | "media.pickDocuments" | "media.clipboardImage", MediaFile[]>> = {};
  private recordingStartedAt = 0;
  private nextRecording = 1;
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

  /** Finish the live fake recording (also used to simulate `audio.interrupted`). */
  stopFakeRecording(pcmBytes = 32000): Recording {
    const id = this.recordingId;
    if (!id) throw "failed: not recording";
    this.recordingId = null;
    const wav = fakeWAV(pcmBytes);
    const recording: Recording = { recordingId: id, mimeType: "audio/wav", durationMs: Math.round(pcmBytes / 32), sizeBytes: wav.length, createdAt: this.recordingStartedAt };
    this.recordings.set(id, { recording, base64: toBase64(wav) });
    return recording;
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
        return this.ssh;
      case "ssh.connect":
        if (this.ssh.state === "idle") this.setSSH({ state: "connected" });
        return this.ssh;
      case "ssh.disconnect":
        for (const ch of this.channels.values()) ch.close("disconnected");
        this.setSSH({ state: "idle", connectedAt: undefined });
        return null;
      case "channel.open": {
        if (this.ssh.state !== "connected") throw "not_connected: ssh is " + this.ssh.state;
        // No update server here, so no lane: the app goes on to the daemon's own port.
        if (p.port === LANE_PORT) throw "failed: Could not open channel to port " + LANE_PORT;
        const channelId = `ch${this.nextChannel++}`;
        const bridge = this;
        const utf8 = new TextDecoder();
        let pending = new Uint8Array(0);
        const ch: FakeChannel = {
          channelId,
          port: p.port,
          written: [],
          closed: false,
          push: (...lines) => { if (!ch.closed) bridge.emit({ type: "channel.lines", channelId, lines }); },
          pushBytes: (chunk) => {
            if (ch.closed) return;
            const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
            const joined = new Uint8Array(pending.length + bytes.length);
            joined.set(pending);
            joined.set(bytes, pending.length);
            const lines: string[] = [];
            let start = 0;
            for (let nl = joined.indexOf(10, start); nl !== -1; nl = joined.indexOf(10, start)) {
              lines.push(utf8.decode(joined.subarray(start, nl)));
              start = nl + 1;
            }
            pending = joined.slice(start);
            if (lines.length) bridge.emit({ type: "channel.lines", channelId, lines });
          },
          close: (error) => {
            if (ch.closed) return;
            if (pending.length) bridge.emit({ type: "channel.lines", channelId, lines: [utf8.decode(pending)] });
            pending = new Uint8Array(0);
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
      case "media.pickPhotos":
      case "media.takePhoto":
      case "media.clipboardImage":
        return { files: this.mediaFiles[method] ?? [FAKE_PNG(method === "media.takePhoto" ? "Camera photo.png" : "IMG_0001.png")] };
      case "media.pickDocuments":
        return { files: this.mediaFiles[method] ?? [] };
      case "audio.permission":
        if (p.request && this.audioPermission === "undetermined") this.audioPermission = "granted";
        return { status: this.audioPermission };
      case "audio.start":
        if (this.audioPermission !== "granted") throw "denied: microphone";
        if (this.recordingId) throw "failed: already recording";
        this.recordingId = `fake-rec-${this.nextRecording++}`;
        this.recordingStartedAt = Date.now();
        return { recordingId: this.recordingId };
      case "audio.stop":
        return this.stopFakeRecording();
      case "audio.cancel":
        this.recordingId = null;
        return null;
      case "audio.list":
        return { recordings: [...this.recordings.values()].map((r) => r.recording) };
      case "audio.read": {
        const r = this.recordings.get(p.recordingId);
        if (!r) throw "failed: no such recording";
        return { base64: r.base64, mimeType: r.recording.mimeType };
      }
      case "audio.delete":
        this.recordings.delete(p.recordingId);
        return null;
      case "media.save":
        return { saved: true };
      case "share.present":
        return { completed: true };
      default:
        if (V1_METHODS.includes(method)) return null;
        throw `unknown_method: ${method}`;
    }
  }
}

/** 1×1 PNG (for media.* defaults). */
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
function FAKE_PNG(name: string): MediaFile {
  return { name, mimeType: "image/png", sizeBytes: 70, base64: PNG_1X1, width: 1, height: 1 };
}

/** 16 kHz mono 16-bit WAV with `pcmBytes` of silence. */
export function fakeWAV(pcmBytes: number): Uint8Array {
  const out = new Uint8Array(44 + pcmBytes);
  const v = new DataView(out.buffer);
  const ascii = (o: number, s: string) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  ascii(0, "RIFF"); v.setUint32(4, 36 + pcmBytes, true); ascii(8, "WAVE"); ascii(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true);
  v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); ascii(36, "data"); v.setUint32(40, pcmBytes, true);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}
