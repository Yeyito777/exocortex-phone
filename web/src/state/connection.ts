/**
 * The one wording of the connection state (SSH tunnel + daemon channel), used
 * by the sidebar's empty state and pill, the chat header and the settings
 * card. Pure; `App.connection` is the computed signal and `App.reconnect()`
 * the one "Retry"/"Reconnect" action.
 */
import type { SSHState } from "../bridge/types";
import type { DaemonStatus } from "../daemon/client";

export type ConnectionPhase = "connected" | "syncing" | "connecting" | "reconnecting" | "retrying" | "failed" | "offline";

export interface ConnectionView {
  phase: ConnectionPhase;
  connected: boolean;
  /** "Connected", "Syncing…", "Connecting…", "Reconnecting…", "Offline · retrying", "Connection failed", "Offline". */
  label: string;
  /** The error behind a non-connected state, if any. */
  error: string | null;
  /** Connecting with nothing to retry yet: no Reconnect button. */
  pending: boolean;
}

export function connectionView(status: DaemonStatus, ssh: SSHState | null, lastError: string | null): ConnectionView {
  const view = (phase: ConnectionPhase, label: string, error: string | null = null, pending = false): ConnectionView =>
    ({ phase, connected: phase === "connected", label, error, pending });
  if (status === "ready") return view("connected", "Connected");
  if (status === "handshaking") return view("syncing", "Syncing…", null, true);
  if (ssh && ssh.state !== "connected") {
    if (ssh.state === "waiting") return view("retrying", "Offline · retrying", ssh.error ?? lastError);
    if (ssh.state === "failed") return view("failed", "Connection failed", ssh.error ?? lastError);
    return view("connecting", "Connecting…", null, true);
  }
  // The tunnel is up (or there is none, e.g. the fake bridge): the daemon channel is what is missing.
  if (status === "connecting") return lastError ? view("reconnecting", "Reconnecting…", lastError) : view("connecting", "Connecting…", null, true);
  return view("offline", "Offline", lastError);
}
