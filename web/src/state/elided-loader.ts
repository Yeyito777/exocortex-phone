/**
 * Fetches elided history blocks (state/transcript/elided.ts) with
 * `load_display_blocks`. Route replies through their request so a late reply
 * cannot fill a replacement turn at the same history indexes. Track what is
 * in flight and what the daemon no longer has until the requested work is
 * present. Nothing here rejects: a failed fetch leaves the blocks
 * elided (a tool call shows its label until a later look fetches it).
 */
import { DaemonError, type DaemonClient } from "../daemon/client";
import type { DisplayBlocksLoadedEvent, ElidedBlockRef } from "../daemon/types";
import { MAX_RANGES_PER_REQUEST, elidedRefs, rangesFor, refKey, sameAssistantWork, stillElided, type BlockRange } from "./transcript/elided";
import type { Msg } from "./transcript/model";
import type { TranscriptStore, Transcripts } from "./transcripts";

/** Replies a fill follows before it gives up (each one brings at least a block; the daemon caps one at 2 MB). */
const MAX_ROUNDS = 40;

export interface FillOptions {
  /** Stop the reply at about this many bytes and take what came (the open's prefetch). */
  maxBytes?: number;
  /** One range per block, in the order given, so a reply cut at its limit keeps the first ones. */
  perBlock?: boolean;
}

type Select = (msgs: readonly Msg[], skip: ReadonlySet<string>) => ElidedBlockRef[];

export class ElidedLoader {
  private readonly wanted = new Map<string, ElidedBlockRef[]>();
  private flushScheduled = false;

  constructor(private readonly client: DaemonClient, private readonly transcripts: Transcripts) {}

  /** Fetch what `select` picks, again after each reply, until none is left or the daemon no longer has it. */
  async fill(convId: string, select: Select, opts: FillOptions = {}): Promise<void> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const store = this.transcripts.peek(convId);
      if (!store) return;
      const refs = select(store.current.messages, store.elidedUnavailable);
      if (!refs.length) return;
      const waits = new Set<Promise<boolean>>();
      const fresh: ElidedBlockRef[] = [];
      for (const ref of refs) {
        const inflight = store.elidedInflight.get(refKey(ref));
        if (inflight) waits.add(inflight);
        else fresh.push(ref);
      }
      if (fresh.length) waits.add(this.request(store, fresh, opts));
      const ok = await Promise.all(waits);
      if (opts.maxBytes !== undefined || ok.includes(false)) return;
    }
  }

  /** Fetch these blocks (those still elided). */
  fillRefs(convId: string, refs: readonly ElidedBlockRef[]): Promise<void> {
    return refs.length ? this.fill(convId, (msgs, skip) => stillElided(msgs, refs, skip)) : Promise.resolve();
  }

  /** Every elided block of the loaded history (Find in chat). */
  fillAll(convId: string): Promise<void> {
    return this.fill(convId, (msgs, skip) => elidedRefs(msgs, skip));
  }

  /** Copy or share the selected response, even if a refresh reuses its render key. */
  async fillMessage(convId: string, msg: Msg): Promise<Msg> {
    if (msg.kind !== "assistant") return msg;
    const refs = elidedRefs([msg]);
    if (!refs.length) return msg;
    await this.fillRefs(convId, refs);
    const current = this.transcripts.peek(convId)?.current.messages.find(m => m.key === msg.key);
    return current?.kind === "assistant" && sameAssistantWork(msg, current) ? current : msg;
  }

  /** Rows that show elided blocks ask for them; one request per frame's worth of rows. */
  want(convId: string, refs: readonly ElidedBlockRef[]): void {
    if (!refs.length) return;
    const list = this.wanted.get(convId);
    if (list) list.push(...refs);
    else this.wanted.set(convId, [...refs]);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setTimeout(() => {
      this.flushScheduled = false;
      for (const [id, wanted] of this.wanted) void this.fillRefs(id, wanted);
      this.wanted.clear();
    }, 0);
  }

  private request(store: TranscriptStore, refs: ElidedBlockRef[], opts: FillOptions): Promise<boolean> {
    const ranges: BlockRange[] = opts.perBlock
      ? refs.slice(0, MAX_RANGES_PER_REQUEST).map((r) => ({ entry: r.entry, start: r.block, end: r.block + 1 }))
      : rangesFor(refs);
    const covered = refs.filter((r) => rangeIndex(ranges, r) >= 0);
    const convId = store.convId;
    const p = this.client.request<DisplayBlocksLoadedEvent>(
      { type: "load_display_blocks", convId, ranges, ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}) },
      { accept: (e) => e.type === "display_blocks_loaded" && e.convId === convId },
    ).then((e) => {
      // If the page changed, let fill() select fresh ranges. A range can
      // include intervening blocks, so don't apply a partially stale reply.
      if (covered.some(r => store.elidedInflight.get(refKey(r)) !== p)) return true;
      store.dispatch(e);
      // A block the reply answered but that is still elided no longer exists (the history changed).
      const answered = answeredUpTo(ranges, e);
      const gone = stillElided(store.current.messages, covered.filter((r) => answered(r)));
      for (const r of gone) store.elidedUnavailable.add(refKey(r));
      return true;
    }, (err: unknown) => {
      // An older daemon (Unknown command) or a refused selection: never ask again.
      // A lost connection or a timeout: a later look asks again.
      if (err instanceof DaemonError) for (const r of covered) {
        if (store.elidedInflight.get(refKey(r)) === p) store.elidedUnavailable.add(refKey(r));
      }
      return false;
    });
    for (const r of covered) store.elidedInflight.set(refKey(r), p);
    void p.then(() => {
      for (const r of covered) if (store.elidedInflight.get(refKey(r)) === p) store.elidedInflight.delete(refKey(r));
    });
    return p;
  }
}

function rangeIndex(ranges: readonly BlockRange[], ref: ElidedBlockRef): number {
  return ranges.findIndex((g) => g.entry === ref.entry && ref.block >= g.start && ref.block < g.end);
}

/**
 * Which requested blocks a reply answered: all of them, unless it reached its
 * size limit; then the ranges before the last one it answered, and that one up
 * to where it stopped.
 */
function answeredUpTo(ranges: readonly BlockRange[], e: DisplayBlocksLoadedEvent): (ref: ElidedBlockRef) => boolean {
  if (!e.truncated) return () => true;
  const last = e.ranges[e.ranges.length - 1];
  const lastAt = last ? ranges.findIndex((g) => g.entry === last.entry && g.start === last.start) : -1;
  return (ref) => {
    const at = rangeIndex(ranges, ref);
    if (at < 0 || lastAt < 0) return false;
    return at < lastAt || (at === lastAt && ref.block < last!.start + last!.blocks.length);
  };
}
