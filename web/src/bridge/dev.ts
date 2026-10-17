import { BaseBridge } from "./base";

/**
 * Desktop-browser transport: JSON over a WebSocket to dev/bridge-server.ts.
 *
 *   web → server  { id, method, params }
 *   server → web  { id, result } | { id, error: "<code>: <message>" } | { events: [...] }
 *
 * The server implements ssh.* / channel.* with real `ssh whale -W` channels and
 * stubs everything else. A few methods only make sense in the page and are
 * completed here (reloads).
 */
export class DevBridge extends BaseBridge {
  readonly kind = "dev" as const;
  private ws: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();

  constructor(private readonly url: string) {
    super();
  }

  protected install(): void {
    // Events arrive over the socket; nothing to install on window.
  }

  private connect(): Promise<WebSocket> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
    if (this.opening) return this.opening;
    this.opening = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      ws.onopen = () => { this.ws = ws; this.opening = null; resolve(ws); };
      ws.onerror = () => { this.opening = null; reject("unavailable: dev bridge server unreachable"); };
      ws.onclose = () => {
        if (this.ws === ws) this.ws = null;
        for (const p of this.pending.values()) p.reject("not_connected: dev bridge closed");
        this.pending.clear();
        // The server owned our channels; tell the app they are gone, then retry.
        setTimeout(() => this.reconnectAfterDrop(), 1000);
      };
      ws.onmessage = (msg) => this.receive(String(msg.data));
    });
    return this.opening;
  }

  private reconnectAfterDrop(): void {
    this.connect().then(
      () => this.invoke("ssh.status", undefined).then((s) => this.dispatch([{ type: "ssh.state", ...(s as object) }])),
      () => setTimeout(() => this.reconnectAfterDrop(), 2000),
    );
  }

  private receive(text: string): void {
    let msg: { id?: number; result?: unknown; error?: string; events?: unknown[] };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.events) {
      this.dispatch(msg.events);
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error !== undefined) p.reject(msg.error);
      else p.resolve(msg.result ?? null);
    }
  }

  protected async invoke(method: string, params: unknown): Promise<unknown> {
    if (method === "shell.reload" || method === "updates.apply" || method === "updates.rollback") {
      // The server records the (fake) activation; the page reload happens here.
      try { await this.send0(method, params); } catch { /* reload anyway */ }
      setTimeout(() => location.reload(), 30);
      return null;
    }
    if (method === "clipboard.writeText") {
      const text = (params as { text?: string } | undefined)?.text ?? "";
      try { await navigator.clipboard?.writeText(text); } catch { /* permissions */ }
    }
    return this.send0(method, params);
  }

  private async send0(method: string, params: unknown): Promise<unknown> {
    const ws = await this.connect();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
}

export function defaultDevBridgeURL(): string {
  const param = new URLSearchParams(location.search).get("bridge");
  if (param && /^wss?:/.test(param)) return param;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  // Under `bun run dev` the page is served by Vite; talk to the bridge server directly.
  if (import.meta.env?.DEV) return `${proto}//${location.hostname}:${import.meta.env.VITE_BRIDGE_PORT ?? "5199"}/__bridge`;
  return `${proto}//${location.host}/__bridge`;
}
