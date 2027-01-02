/**
 * Startup and resume timing, reported to the update server's log
 * (`bun run publish -- --reports`, event `startup` / `resume`) so a cold start
 * on the phone can be measured without touching it.
 *
 * Times are ms since the page started loading (performance.now()). Stages:
 *   boot       main module running
 *   bridge     shell.hello answered
 *   hydrated   storage read + caches applied (sub-timings in `hydrate`)
 *   render     first render() returned; `paint` the frame after it
 *   ssh        the shell's SSH link up (its connectedAt, when it came after boot)
 *   channel    daemon channel opened (handshaking); asked for before the first render when the link is up
 *   ready      daemon answered the bootstrap ping
 *   sidebar    the daemon's conversation list applied
 *   chat       the open conversation's daemon copy applied, `chatPaint` the frame after
 */
import type { Bridge } from "../../bridge/types";
import { postReport } from "./update-server";

type Marks = Record<string, number>;

const now = () => Math.round(performance.now());

class StartupTiming {
  readonly marks: Marks = {};
  readonly detail: Record<string, unknown> = {};
  private sent = false;

  /** First time only: later reconnects don't move a cold-start stage. */
  mark(name: string, at = now()): void {
    if (!(name in this.marks)) this.marks[name] = at;
  }

  set(key: string, value: unknown): void {
    this.detail[key] = value;
  }

  /** Report once, when the stages that matter are in (or at the deadline with what there is). */
  report(bridge: Bridge, extra: Record<string, unknown>): void {
    if (this.sent) return;
    this.sent = true;
    void send(bridge, "startup", { marks: this.marks, ...this.detail, ...extra });
  }

  get reported(): boolean {
    return this.sent;
  }
}

export const startup = new StartupTiming();
if (typeof window !== "undefined") (window as unknown as { __exoStartup?: StartupTiming }).__exoStartup = startup;

/** One resume (foreground after background): ms from active to each stage. */
export function reportResume(bridge: Bridge, data: Record<string, unknown>): void {
  void send(bridge, "resume", data);
}

/** How long a message took from his tap to whale having it, no content. `micMs`: from touching the microphone to recording. */
export function reportSend(bridge: Bridge, data: { ms: number; queued?: 1; voice?: 1; micMs?: number }): void {
  void send(bridge, "send", data);
}

/** One gesture's frame timings (ui/frame-probe.ts). */
export function reportFrames(bridge: Bridge, message: string, data: Record<string, unknown>): void {
  void send(bridge, "frames", data, message);
}

async function send(bridge: Bridge, event: string, data: Record<string, unknown>, message?: string): Promise<void> {
  const hello = bridge.hello;
  if (hello.bundle.source === undefined || !bridge.has("channel.open")) return;
  const marks = (data.marks ?? data) as Marks;
  const summary = Object.entries(marks).filter(([, v]) => typeof v === "number").map(([k, v]) => `${k} ${v}`).join(" · ");
  const report = {
    at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    device: [hello.device.name ?? "iPhone", hello.device.model, `iOS ${hello.device.systemVersion}`].join(" · "),
    shellBuild: hello.shell.build,
    bundleVersion: hello.bundle.version,
    event,
    message: (message ?? summary).slice(0, 300),
    data,
  };
  // The link may still be busy right after connecting: a few tries, then give up quietly.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await postReport(bridge, report);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
    }
  }
}
