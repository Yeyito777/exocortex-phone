import { BaseBridge } from "./base";

interface ExoMessageHandler {
  postMessage(message: { method: string; params?: unknown }): Promise<unknown>;
}

declare global {
  interface Window {
    webkit?: { messageHandlers?: { exo?: ExoMessageHandler } };
    __exoNative?: { dispatch(events: unknown): void };
  }
}

export function hasNativeBridge(): boolean {
  return typeof window !== "undefined" && !!window.webkit?.messageHandlers?.exo;
}

/** WKWebView transport: `exo` script message handler with reply + `__exoNative.dispatch`. */
export class NativeBridge extends BaseBridge {
  readonly kind = "native" as const;

  protected install(): void {
    window.__exoNative = { dispatch: (events) => this.dispatch(events) };
  }

  protected invoke(method: string, params: unknown): Promise<unknown> {
    const handler = window.webkit?.messageHandlers?.exo;
    if (!handler) return Promise.reject("unavailable: native bridge missing");
    return handler.postMessage(params === undefined ? { method } : { method, params });
  }
}
