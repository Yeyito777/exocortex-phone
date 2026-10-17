import { DevBridge, defaultDevBridgeURL } from "./dev";
import { FakeBridge } from "./fake";
import { NativeBridge, hasNativeBridge } from "./native";
import type { Bridge } from "./types";

export * from "./types";
export { NativeBridge, DevBridge, FakeBridge };

/**
 * Pick the transport for this page:
 * - WKWebView with the `exo` handler → NativeBridge
 * - `?bridge=fake` → FakeBridge (offline demo, no daemon)
 * - otherwise → DevBridge (`?bridge=ws://…` or same-origin `/__bridge`)
 */
export function detectBridge(): Bridge {
  if (hasNativeBridge()) return new NativeBridge();
  const param = new URLSearchParams(location.search).get("bridge");
  if (param === "fake") return new FakeBridge();
  return new DevBridge(defaultDevBridgeURL());
}
