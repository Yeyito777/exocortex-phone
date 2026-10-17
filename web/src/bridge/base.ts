import {
  BridgeError,
  type Bridge,
  type BridgeEventOf,
  type BridgeEventType,
  type BridgeKind,
  type BridgeMethod,
  type Hello,
  type ParamsOf,
  type ResultOf,
} from "./types";

type AnyEvent = { type: string } & Record<string, unknown>;
type Listener = (event: AnyEvent) => void;

/** Shared event fan-out and call plumbing; transports implement `invoke`. */
export abstract class BaseBridge implements Bridge {
  abstract readonly kind: BridgeKind;
  private helloValue: Hello | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly anyListeners = new Set<Listener>();

  protected abstract invoke(method: string, params: unknown): Promise<unknown>;
  /** Install the native → web sink before `shell.hello` (queued events flush after it). */
  protected abstract install(): void;

  get hello(): Hello {
    if (!this.helloValue) throw new Error("bridge not started");
    return this.helloValue;
  }

  async start(): Promise<Hello> {
    this.install();
    this.helloValue = (await this.invoke("shell.hello", undefined)) as Hello;
    return this.helloValue;
  }

  call<M extends BridgeMethod>(method: M, ...params: ParamsOf<M> extends undefined ? [params?: ParamsOf<M>] : [params: ParamsOf<M>]): Promise<ResultOf<M>> {
    return this.invoke(method, params[0]).then(
      (value) => value as ResultOf<M>,
      (reason) => { throw BridgeError.from(reason); },
    );
  }

  send<M extends BridgeMethod>(method: M, ...params: ParamsOf<M> extends undefined ? [params?: ParamsOf<M>] : [params: ParamsOf<M>]): void {
    try {
      this.invoke(method, params[0]).catch(() => {});
    } catch {
      // fire-and-forget
    }
  }

  has(method: string): boolean {
    return this.helloValue?.methods.includes(method) ?? false;
  }

  on<T extends BridgeEventType>(type: T, listener: (event: BridgeEventOf<T>) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    const l = listener as unknown as Listener;
    set.add(l);
    return () => set!.delete(l);
  }

  onAny(listener: Listener): () => void {
    this.anyListeners.add(listener);
    return () => this.anyListeners.delete(listener);
  }

  /** Deliver one native batch, in order. A throwing listener never blocks the rest. */
  protected dispatch(events: unknown): void {
    if (!Array.isArray(events)) return;
    for (const raw of events) {
      if (!raw || typeof raw !== "object" || typeof (raw as AnyEvent).type !== "string") continue;
      const event = raw as AnyEvent;
      const set = this.listeners.get(event.type);
      if (set) for (const l of [...set]) safeCall(l, event);
      for (const l of [...this.anyListeners]) safeCall(l, event);
    }
  }
}

function safeCall(listener: Listener, event: AnyEvent): void {
  try {
    listener(event);
  } catch (err) {
    queueMicrotask(() => { throw err; });
  }
}
