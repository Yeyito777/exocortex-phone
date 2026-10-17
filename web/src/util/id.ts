/**
 * RFC 4122 v4 UUID. `crypto.randomUUID` needs a secure context, which a custom
 * `exo://` scheme origin may not be; `getRandomValues` works everywhere.
 */
export function uuid(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === "function") {
    try { return c.randomUUID(); } catch { /* insecure context */ }
  }
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Client conversation id in the daemon's `<epochMs>-<6 hex>` shape. */
export function newConversationId(): string {
  const b = new Uint8Array(3);
  globalThis.crypto.getRandomValues(b);
  return `${Date.now()}-${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}
