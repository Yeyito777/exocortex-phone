/**
 * Frame timings of the chat's element animations on the phone itself (owner
 * report Dec 11: the swipe-to-reply bubble and the composer rising with the
 * keyboard looked ~20 fps). While one runs, every animation frame is stamped
 * and what the eye sees is sampled (the row's transform, the composer's top);
 * at its end one `frames` report goes to the update server's log
 * (`bun run publish -- --reports`), as startup timing does. A few per session.
 */
import type { Bridge } from "../bridge/types";
import { reportFrames } from "../state/ops/startup";

let bridge: Bridge | null = null;
let sent = 0;
const MAX_REPORTS = 40;

export function setFrameProbeBridge(b: Bridge): void {
  bridge = b;
}

export interface GestureProbe {
  /** One input the gesture handled (a touchmove). */
  input(): void;
  end(): void;
}

const NONE: GestureProbe = { input() {}, end() {} };

/** Stamp frames until end(); `sample` is what the eye sees, read once a frame (a change is a visible move). */
export function probeGesture(kind: string, sample: () => string | number | null): GestureProbe {
  if (!bridge || sent >= MAX_REPORTS || document.visibilityState !== "visible") return NONE;
  const stamps: number[] = [];
  let moves = 0;
  let inputs = 0;
  let last: string | number | null = sample();
  let live = true;
  const tick = (t: number) => {
    if (!live) return;
    stamps.push(t);
    const now = sample();
    if (now !== last) { moves++; last = now; }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return {
    input() { inputs++; },
    end() {
      if (!live) return;
      live = false;
      if (stamps.length < 4 || !bridge || sent >= MAX_REPORTS) return;
      const dur = stamps[stamps.length - 1]! - stamps[0]!;
      if (dur < 100) return;
      const iv = stamps.slice(1).map((t, i) => t - stamps[i]!).sort((a, b) => a - b);
      const q = (f: number) => Math.round(iv[Math.min(iv.length - 1, Math.floor(iv.length * f))]! * 10) / 10;
      const fps = Math.round((iv.length / dur) * 1000);
      const data = {
        kind, ms: Math.round(dur), frames: iv.length, fps,
        medianMs: q(0.5), p95Ms: q(0.95), maxMs: q(1), long: iv.filter((x) => x > 25).length,
        moves, movesPerSec: Math.round((moves / dur) * 1000), inputs,
      };
      sent++;
      reportFrames(bridge, `${kind} ${fps}fps · moves ${data.movesPerSec}/s · p95 ${data.p95Ms}ms · max ${data.maxMs}ms · long ${data.long}${inputs ? ` · inputs ${inputs}` : ""}`, data);
    },
  };
}
