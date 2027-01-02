/**
 * Boot sequence (cold start must be instant):
 *   1. detect + start the bridge (shell.hello)
 *   2. hydrate stores from native storage (sidebar, open transcript, settings, ui)
 *   3. first render → shell.ready (marks this bundle healthy for the watchdog)
 *   4. start network: daemon connection, update watcher, background cache warm-up
 */
// Base styles first: component stylesheets (imported by the modules below) override them.
import { liftChat } from "./ui/keyboard-lift";
import { installInsets } from "./ui/insets";
import { probeGesture, setFrameProbeBridge } from "./ui/frame-probe";
import "./styles/base.css";
import { render } from "preact";
import { detectBridge } from "./bridge";
import type { Bridge } from "./bridge/types";
import { App } from "./state/app";
import { startup } from "./state/ops/startup";
import { AppContext } from "./ui/context";
import { preloadLazyChunks, setLazyFailureReporter } from "./ui/lazy";
import { Root } from "./ui/Root";
import "./styles/markdown.css";

function installErrorForwarding(bridge: Bridge): void {
  let sent = 0;
  const forward = (message: string, data?: unknown) => {
    if (sent++ > 50) return; // never flood the report log
    bridge.send("shell.log", { level: "error", message, ...(data !== undefined ? { data } : {}) });
  };
  window.addEventListener("error", (e: ErrorEvent) => {
    // Benign: anchoring adjusts scroll inside ResizeObserver callbacks; the rest is delivered next frame.
    if (/ResizeObserver loop/.test(e.message)) { e.stopImmediatePropagation(); return; }
    forward(`js error: ${e.message}`, { source: e.filename, line: e.lineno, col: e.colno, stack: e.error?.stack });
  });
  window.addEventListener("unhandledrejection", (e: PromiseRejectionEvent) => {
    const r = e.reason;
    forward(`unhandled rejection: ${r instanceof Error ? r.message : String(r)}`, r instanceof Error ? { stack: r.stack } : undefined);
  });
}

function installGestureTracking(app: App): void {
  // A notification or live render can remove the touched row, photo or
  // menu. The finger still releases on the original target, outside window.
  const release = (event: Event) => {
    const e = event as TouchEvent;
    if (!e.targetTouches.length) {
      e.target?.removeEventListener("touchend", release, true);
      e.target?.removeEventListener("touchcancel", release, true);
    }
    app.ui.touching.value = e.touches.length > 0;
  };
  window.addEventListener("touchstart", (e) => {
    app.ui.touching.value = true;
    e.target?.addEventListener("touchend", release, { passive: true, capture: true });
    e.target?.addEventListener("touchcancel", release, { passive: true, capture: true });
  }, { passive: true, capture: true });
}

function installKeyboardLayout(app: App): void {
  const root = document.documentElement;
  setFrameProbeBridge(app.bridge);
  let probe: { end(): void } | null = null;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  app.bridge.on("keyboard", (k) => {
    // Frame timings of the composer riding the keyboard (frame-probe.ts): its top, once a frame.
    probe?.end();
    if (probeTimer) clearTimeout(probeTimer);
    const composer = document.querySelector<HTMLElement>(".chat-page .composer");
    probe = composer ? probeGesture(k.visible ? "keyboard-open" : "keyboard-close", () => Math.round(composer.getBoundingClientRect().top)) : null;
    probeTimer = setTimeout(() => { probe?.end(); probe = null; }, Math.max(0, k.duration) * 1000 + 150);
    root.style.setProperty("--kb-duration", `${Math.max(0, k.duration)}s`);
    if (k.curve) root.style.setProperty("--kb-curve", k.curve);
    const kb = k.visible ? Math.max(0, k.height) : 0;
    root.style.setProperty("--kb", `${kb}px`);
    liftChat(root, kb, k.duration, k.curve ?? "");
  });
  // WebKit must never shift the page for the focused input: undo any attempt.
  addEventListener("scroll", () => { if (scrollX || scrollY) scrollTo(0, 0); }, { passive: true });
  const vv = window.visualViewport;
  vv?.addEventListener("scroll", () => { if (vv.offsetTop) scrollTo(0, 0); });
}

function devSafeAreas(): boolean {
  // ?safe=47,34 simulates an iPhone's insets in desktop browsers.
  const p = new URLSearchParams(location.search).get("safe");
  if (!p) return false;
  const [top = "0", bottom = "0"] = p.split(",");
  document.documentElement.style.setProperty("--sat", `${top}px`);
  document.documentElement.style.setProperty("--sab", `${bottom}px`);
  return true;
}

async function boot(): Promise<void> {
  // Boot timing (Diagnostics, e2e): module evaluated → first render.
  performance.mark("exo:boot");
  startup.mark("boot");
  const simulated = devSafeAreas();
  const bridge = await detectBridge();
  installErrorForwarding(bridge);
  await bridge.start();
  startup.mark("bridge");
  const app = new App(bridge);
  app.client.dial();
  (window as unknown as { __exoApp?: App }).__exoApp = app;
  setLazyFailureReporter((message) => app.ui.toast(message, "error"));
  installGestureTracking(app);
  installKeyboardLayout(app);
  try {
    await Promise.all([app.hydrate(), simulated ? null : installInsets(app.persist)]);
  } catch (err) {
    // A corrupt cache must never keep the app from booting (the watchdog would roll back).
    bridge.send("shell.log", { level: "error", message: `hydrate failed: ${err instanceof Error ? err.message : String(err)}` });
  }
  startup.mark("hydrated");
  const mount = document.getElementById("app")!;
  render(<AppContext.Provider value={app}><Root /></AppContext.Provider>, mount);
  performance.mark("exo:first-render");
  startup.mark("render");
  requestAnimationFrame(() => startup.mark("paint"));
  // After the first frame — but never depend on rAF alone: a web view launched in
  // the background may not paint, and a missing shell.ready rolls the bundle back.
  let started = false;
  const ready = () => {
    if (started) return;
    started = true;
    bridge.send("shell.ready", { version: bridge.hello.bundle.version });
    app.start();
    // Lazy screens (ui/lazy.ts) load in idle time once the bootstrap has settled.
    setTimeout(preloadLazyChunks, 3000);
  };
  requestAnimationFrame(ready);
  setTimeout(ready, 150);
}

boot().catch((err: unknown) => {
  const mount = document.getElementById("app")!;
  const text = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
  mount.innerHTML = `<div class="boot-error"><b>Exocortex failed to start.</b><pre></pre></div>`;
  mount.querySelector("pre")!.textContent = text;
  try { window.webkit?.messageHandlers?.exo?.postMessage({ method: "shell.log", params: { level: "error", message: `boot failed: ${text}` } }); } catch { /* nothing else to do */ }
});
