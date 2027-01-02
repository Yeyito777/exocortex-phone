/**
 * The phone's lane to the daemon, `GET /v1/lane` (docs/LANE.md): the same NDJSON
 * conversation as the daemon's own port, with what a slow link makes expensive
 * taken out.
 *
 * Down, the bytes are one raw deflate stream, flushed after every batch of
 * lines: the daemon's JSON repeats itself, so 5 to 10 times less crosses the
 * link. Up, lines go through as they are.
 *
 * On connect the phone asks for the open chat and the daemon also sends the
 * conversation list, which can be a hundred times larger. Whichever the daemon
 * finished first used to go first; here the chat always does.
 */
import { connect, type NetConnectOpts } from "node:net";
import type { Duplex } from "node:stream";
import { constants, createDeflateRaw } from "node:zlib";

/** How long the list waits for the chat asked for before it. */
export const CHAT_FIRST_MS = 2500;
/** A command line longer than this is not looked into. */
const PEEK = 4096;
const LIST = '{"type":"conversations_list"';
const LOADED = '{"type":"conversation_loaded"';

type Ask = { reqId: string; convId: string };

/** The `load_conversation` a line asks for, if it is one. */
function askOf(line: string): Ask | null {
  if (!line.slice(0, PEEK).includes('"load_conversation"')) return null;
  try {
    const cmd = JSON.parse(line) as { type?: unknown; reqId?: unknown; convId?: unknown };
    return cmd.type === "load_conversation" && typeof cmd.reqId === "string" && typeof cmd.convId === "string" ? { reqId: cmd.reqId, convId: cmd.convId } : null;
  } catch {
    return null;
  }
}

/**
 * Lets the chat asked for overtake the conversation list and what came after
 * it. Nothing else changes places: an event of that same chat ends the wait,
 * because the load must stay in order with it.
 */
export class ChatFirst {
  private asked: Ask | null = null;
  private held: string[] | null = null;
  private listSeen = false;

  constructor(private readonly emit: (lines: string[]) => void) {}

  /** A command from the phone. */
  up(line: string): void {
    if (!this.listSeen) this.asked = askOf(line) ?? this.asked;
  }

  /** True while the list waits: the caller ends it after CHAT_FIRST_MS. */
  get waiting(): boolean { return this.held !== null; }

  /** An event from the daemon. */
  down(line: string): void {
    if (this.held) {
      if (line.startsWith(LOADED) && line.includes(`"reqId":${JSON.stringify(this.asked!.reqId)}`)) {
        const held = this.held;
        this.held = null;
        this.emit([line, ...held]);
      } else {
        this.held.push(line);
        if (this.ofAskedChat(line)) this.release();
      }
      return;
    }
    if (!this.listSeen) {
      if (line.startsWith(LOADED)) this.asked = null;
      if (line.startsWith(LIST)) {
        this.listSeen = true;
        if (this.asked) { this.held = [line]; return; }
      }
    }
    this.emit([line]);
  }

  /** An event of the asked chat's transcript (its row in the list is not one). */
  private ofAskedChat(line: string): boolean {
    const convId = this.asked!.convId;
    if (line.startsWith('{"type":"conversation_updated"') || !line.includes(convId)) return false;
    try {
      return (JSON.parse(line) as { convId?: unknown }).convId === convId;
    } catch {
      return true;
    }
  }

  /** Lets go of what waits, in the daemon's order. */
  release(): void {
    const held = this.held;
    this.held = null;
    if (held) this.emit(held);
  }
}

/** Calls `onLine` for each complete line of a UTF-8 byte stream, without its newline. */
function lineReader(onLine: (line: string) => void): (chunk: Uint8Array) => void {
  let partial: Buffer[] = [];
  return (chunk) => {
    let start = 0;
    let nl: number;
    while ((nl = chunk.indexOf(10, start)) >= 0) {
      const tail = chunk.subarray(start, nl);
      start = nl + 1;
      const line = partial.length ? Buffer.concat([...partial, tail]) : tail;
      partial = [];
      if (line.length) onLine(Buffer.from(line.buffer, line.byteOffset, line.length).toString("utf8"));
    }
    if (start < chunk.length) partial.push(Buffer.from(chunk.subarray(start)));
  };
}

/** Joins one phone to the daemon at `target`, until either leaves. */
export function runLane(phone: Duplex, target: NetConnectOpts): void {
  const daemon = connect(target);
  const deflate = createDeflateRaw({ level: 6, memLevel: 9 });
  let timer: ReturnType<typeof setTimeout> | null = null;
  const end = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    daemon.destroy();
    phone.destroy();
    deflate.destroy();
  };
  const order = new ChatFirst((lines) => { deflate.write(`${lines.join("\n")}\n`); });
  const fromPhone = lineReader((line) => order.up(line));
  const fromDaemon = lineReader((line) => order.down(line));
  phone.on("data", (chunk: Buffer) => {
    fromPhone(chunk);
    if (!daemon.write(chunk)) phone.pause();
  });
  daemon.on("drain", () => phone.resume());
  daemon.on("data", (chunk: Buffer) => {
    fromDaemon(chunk);
    if (order.waiting) timer ??= setTimeout(() => { order.release(); deflate.flush(constants.Z_SYNC_FLUSH); }, CHAT_FIRST_MS);
    else if (timer) { clearTimeout(timer); timer = null; }
    // What the phone has not taken yet stays with the daemon, not here.
    if (deflate.writableNeedDrain) { daemon.pause(); deflate.once("drain", () => daemon.resume()); }
    deflate.flush(constants.Z_SYNC_FLUSH);
  });
  deflate.on("data", (chunk) => { if (!phone.write(chunk)) deflate.pause(); });
  phone.on("drain", () => deflate.resume());
  daemon.on("end", () => { order.release(); deflate.end(); });
  deflate.on("end", () => phone.end());
  phone.on("end", () => daemon.end());
  for (const s of [phone, daemon]) s.on("error", end);
  deflate.on("error", end);
  phone.on("close", end);
}
