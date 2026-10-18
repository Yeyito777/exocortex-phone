import { NativeBridge, hasNativeBridge } from "./native";
import type { Bridge } from "./types";

export * from "./types";
export { NativeBridge };

/**
 * Pick the transport for this page:
 * - WKWebView with the `exo` handler → NativeBridge
 * - `?bridge=fake` → FakeBridge (offline demo, no daemon)
 * - otherwise → DevBridge (`?bridge=ws://…` or same-origin `/__bridge`)
 * The desktop transports are separate chunks: the phone never loads them.
 */
export async function detectBridge(): Promise<Bridge> {
  if (hasNativeBridge()) return new NativeBridge();
  const param = new URLSearchParams(location.search).get("bridge");
  if (param === "fake") return new (await import("./fake")).FakeBridge();
  const { DevBridge, defaultDevBridgeURL } = await import("./dev");
  return new DevBridge(defaultDevBridgeURL());
}
