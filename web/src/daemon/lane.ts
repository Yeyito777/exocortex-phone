/**
 * The compressed lane to the daemon (server/src/lane.ts, docs/LANE.md): turns a
 * raw channel's bytes back into the daemon's lines. One inflater per channel;
 * every batch the server flushes comes out whole.
 */
import { Inflate } from "fflate";

/** The update server's port (docs/UPDATES.md), which also takes the lane. */
export const LANE_PORT = 46283;
/** Written before the first command. */
export const LANE_HEAD = `GET /v1/lane HTTP/1.1\r\nHost: 127.0.0.1:${LANE_PORT}\r\nConnection: Upgrade\r\nUpgrade: exocortex-lane\r\n\r\n`;
const HEAD_MAX = 2048;

export class LaneReader {
  private readonly decoder = new TextDecoder();
  private text = "";
  private readonly inflate = new Inflate((chunk) => { this.text += this.decoder.decode(chunk, { stream: true }); });
  /** The server's answer until it is complete. */
  private head: string | null = "";
  /** Bytes that crossed the link. */
  wire = 0;

  /** The complete lines these bytes finish. Throws when they are not the lane's stream. */
  push(base64: string): string[] {
    let bin = atob(base64);
    this.wire += bin.length;
    if (this.head !== null) {
      this.head += bin;
      const end = this.head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (this.head.length > HEAD_MAX) throw new Error("No lane here.");
        return [];
      }
      if (!this.head.startsWith("HTTP/1.1 101 ")) throw new Error(`No lane here: ${this.head.slice(0, this.head.indexOf("\r\n"))}`);
      bin = this.head.slice(end + 4);
      this.head = null;
    }
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (bytes.length) this.inflate.push(bytes);
    const end = this.text.lastIndexOf("\n");
    if (end < 0) return [];
    const lines = this.text.slice(0, end).split("\n");
    this.text = this.text.slice(end + 1);
    return lines;
  }
}
