import type { ActionVoiceRecording } from "../state/ops/action-voice";
/**
 * Typed native↔web bridge contract, bridgeVersion 1 (docs/BRIDGE.md).
 *
 * App code talks only to the `Bridge` interface; NativeBridge (WKWebView),
 * DevBridge (desktop browser + dev/bridge-server.ts) and FakeBridge (tests)
 * implement it. When BRIDGE.md gains a method, add it to `BridgeMethods`
 * (params → result) and feature-detect it with `bridge.has(name)`.
 */

export type AppState = "active" | "inactive" | "background";

export interface NotificationTap {
  id: string;
  threadId?: string;
  data?: unknown;
}

/** The first shell that pushes wake, that takes replies in a notification and that checks the link itself on the way back. */
export const PUSH_SHELL = 103;

export interface Hello {
  bridgeVersion: 1;
  shell: { version: string; build: number };
  bundle: { version: string; source: "embedded" | "downloaded"; firstBoot: boolean };
  methods: string[];
  device: { model: string; systemVersion: string; name?: string };
  appState: AppState;
  launch: { notificationTap?: NotificationTap; url?: string; rolledBackFrom?: string };
}

export interface SSHState {
  state: "idle" | "connecting" | "connected" | "waiting" | "failed";
  attempt: number;
  nextRetryAt?: number;
  error?: string;
  host: string;
  hostKeyFingerprint: string;
  connectedAt?: number;
}

export interface SafeArea { top: number; right: number; bottom: number; left: number }

export interface KeyboardInfo {
  visible: boolean;
  /** Overlap with the web view in CSS px. */
  height: number;
  /** Seconds. */
  duration: number;
  /** CSS cubic-bezier(...) string. */
  curve: string;
}

export interface NetworkInfo {
  status: "satisfied" | "unsatisfied" | "requiresConnection";
  expensive: boolean;
  constrained: boolean;
  interface?: "wifi" | "cellular" | "wired" | "other";
}

export interface Recording {
  recordingId: string;
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
  createdAt: number;
}

export interface MediaFile {
  name: string;
  mimeType: string;
  sizeBytes: number;
  base64: string;
  width?: number;
  height?: number;
  text?: string;
  textTruncated?: boolean;
  pageCount?: number;
}

export interface UpdateStatus {
  current: { version: string; source: "embedded" | "downloaded"; createdAt?: string };
  staged?: { version: string; createdAt: string; notes?: string; applyImmediately?: boolean };
  state: "idle" | "checking" | "downloading" | "staged" | "error";
  lastCheckAt?: number;
  lastError?: string;
  shellBuild: number;
}

export type NotificationAuthorization = "notDetermined" | "denied" | "authorized" | "provisional" | "ephemeral";
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Every v1 method: name → [params, result]. */
export interface BridgeMethods {
  "shell.hello": [undefined, Hello];
  "shell.ready": [{ version: string }, null];
  "shell.reload": [{ applyStaged?: boolean } | undefined, null];
  "shell.log": [{ level: LogLevel; message: string; data?: unknown }, null];
  "shell.openURL": [{ url: string }, { opened: boolean }];
  "shell.setIdleTimerDisabled": [{ disabled: boolean }, null];
  "shell.setAppearance": [{ backgroundColor: string; statusBarStyle: "light" | "dark" }, null];
  "shell.setBackgroundWork": [{ active: boolean; reason?: string }, null];
  "shell.getState": [undefined, { appState: AppState; network: NetworkInfo; keyboard: KeyboardInfo; safeArea?: SafeArea }];

  "ssh.status": [undefined, SSHState];
  "ssh.connect": [undefined, SSHState];
  "ssh.disconnect": [undefined, null];
  "channel.open": [{ port: number; framing?: "lines" | "raw" }, { channelId: string }];
  "channel.write": [{ channelId: string; data: string; encoding?: "utf8" | "base64" }, null];
  "channel.close": [{ channelId: string }, null];
  "identity.get": [undefined, { publicKey: string; fingerprint: string }];

  "storage.get": [{ key: string }, string | null];
  "storage.getMany": [{ keys: string[] }, Record<string, string | null>];
  "storage.set": [{ key: string; value: string }, null];
  "storage.setMany": [{ entries: Record<string, string> }, null];
  "storage.remove": [{ key: string }, null];
  "storage.list": [{ prefix: string }, { keys: string[] }];
  "storage.removePrefix": [{ prefix: string }, null];

  "notifications.status": [undefined, { authorization: NotificationAuthorization }];
  "notifications.request": [undefined, { authorization: NotificationAuthorization }];
  "notifications.post": [{ id: string; title: string; body: string; threadId?: string; subtitle?: string; category?: "message"; data?: unknown; sound?: boolean }, null];
  "notifications.remove": [{ ids?: string[]; threadId?: string }, null];
  "notifications.setBadge": [{ count: number }, null];
  "push.register": [undefined, null];

  "audio.permission": [{ request?: boolean } | undefined, { status: "undetermined" | "denied" | "granted" }];
  "audio.start": [undefined, { recordingId: string }];
  "audio.stop": [undefined, Recording];
  "audio.cancel": [undefined, null];
  "audio.list": [undefined, { recordings: Recording[] }];
  "audio.read": [{ recordingId: string }, { base64: string; mimeType: string }];
  "audio.delete": [{ recordingId: string }, null];
  "audio.play": [{ recordingId: string }, null];
  "audio.stopPlayback": [undefined, null];

  "actionVoice.list": [undefined, { recordings: ActionVoiceRecording[] }];
  "actionVoice.retry": [{ recordingId: string }, null];
  "actionVoice.discard": [{ recordingId: string }, null];

  "media.pickPhotos": [{ limit?: number } | undefined, { files: MediaFile[] }];
  "media.takePhoto": [undefined, { files: MediaFile[] }];
  "media.pickDocuments": [{ maxTextChars?: number } | undefined, { files: MediaFile[] }];
  "media.clipboardImage": [undefined, { files: MediaFile[] }];
  "media.save": [{ base64: string; mimeType: string; name: string }, { saved: boolean }];

  "haptics.impact": [{ style: "light" | "medium" | "heavy" | "soft" | "rigid"; intensity?: number }, null];
  "haptics.selection": [undefined, null];
  "haptics.notification": [{ kind: "success" | "warning" | "error" }, null];
  "clipboard.writeText": [{ text: string }, null];
  "clipboard.readText": [undefined, string | null];
  "share.present": [{ text?: string; url?: string; files?: { name: string; mimeType: string; base64: string }[] }, { completed: boolean }];
  "keyboard.dismiss": [undefined, null];

  "updates.status": [undefined, UpdateStatus];
  "updates.check": [undefined, UpdateStatus];
  "updates.apply": [undefined, null];
  "updates.rollback": [undefined, null];
  "updates.list": [undefined, { bundles: { version: string; source: string; createdAt: string; healthy: boolean; active: boolean }[] }];
}

export type BridgeMethod = keyof BridgeMethods;
export type ParamsOf<M extends BridgeMethod> = BridgeMethods[M][0];
export type ResultOf<M extends BridgeMethod> = BridgeMethods[M][1];

/** Native → web events. Unknown types must be ignored (forward compatibility). */
export type BridgeEvent =
  | ({ type: "ssh.state" } & SSHState)
  | { type: "channel.lines"; channelId: string; lines: string[] }
  | { type: "channel.data"; channelId: string; base64: string }
  | { type: "channel.closed"; channelId: string; error?: string }
  | { type: "notifications.tapped"; tap: NotificationTap }
  | { type: "push.token"; token: string; environment: "development" | "production" }
  | { type: "push.error"; error: string }
  | { type: "push.received"; data: unknown }
  | { type: "audio.level"; level: number; recordingId?: string; elapsedMs?: number }
  | { type: "audio.interrupted"; recordingId: string; reason?: "interruption" | "background" | "stopped" | "limit" | string }
  | { type: "audio.playbackEnded"; recordingId: string }
  | { type: "actionVoice.changed" }
  | ({ type: "keyboard" } & KeyboardInfo)
  | { type: "app.state"; state: AppState }
  | ({ type: "network" } & NetworkInfo)
  | { type: "memory.warning" }
  | { type: "url.open"; url: string }
  | ({ type: "updates.state" } & UpdateStatus)
  | { type: "updates.staged"; version: string; notes?: string; applyImmediately?: boolean };

export type BridgeEventType = BridgeEvent["type"];
export type BridgeEventOf<T extends BridgeEventType> = Extract<BridgeEvent, { type: T }>;

export type BridgeErrorCode = "unknown_method" | "bad_params" | "unavailable" | "denied" | "cancelled" | "not_connected" | "failed";

export class BridgeError extends Error {
  constructor(readonly code: BridgeErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "BridgeError";
  }

  /** Parse the native rejection string "<code>: <message>". */
  static from(reason: unknown): BridgeError {
    if (reason instanceof BridgeError) return reason;
    const text = typeof reason === "string" ? reason : reason instanceof Error ? reason.message : String(reason);
    const m = /^([a-z_]+):\s*([\s\S]*)$/.exec(text);
    const codes: BridgeErrorCode[] = ["unknown_method", "bad_params", "unavailable", "denied", "cancelled", "not_connected", "failed"];
    if (m && codes.includes(m[1] as BridgeErrorCode)) return new BridgeError(m[1] as BridgeErrorCode, m[2]!);
    return new BridgeError("failed", text);
  }
}

export type BridgeKind = "native" | "dev" | "fake";

export interface Bridge {
  readonly kind: BridgeKind;
  /** Available after `start()`. */
  readonly hello: Hello;
  /** Performs `shell.hello` and installs the event sink. Must be awaited before anything else. */
  start(): Promise<Hello>;
  call<M extends BridgeMethod>(method: M, ...params: ParamsOf<M> extends undefined ? [params?: ParamsOf<M>] : [params: ParamsOf<M>]): Promise<ResultOf<M>>;
  /** Fire-and-forget (haptics, log). Never throws. */
  send<M extends BridgeMethod>(method: M, ...params: ParamsOf<M> extends undefined ? [params?: ParamsOf<M>] : [params: ParamsOf<M>]): void;
  /** Whether the shell advertises this method (`hello.methods`). */
  has(method: string): boolean;
  /** Subscribe to one event type; returns an unsubscribe function. */
  on<T extends BridgeEventType>(type: T, listener: (event: BridgeEventOf<T>) => void): () => void;
  /** Subscribe to every event (including unknown future types). */
  onAny(listener: (event: { type: string } & Record<string, unknown>) => void): () => void;
}
