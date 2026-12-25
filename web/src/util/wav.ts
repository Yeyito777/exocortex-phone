/**
 * Minimal RIFF/WAVE helpers for voice recordings. The shell records 16 kHz
 * mono 16-bit PCM WAV and has no pause, so a paused-and-resumed recording is
 * several native segments that are joined here before transcription.
 */

export interface PcmFormat {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
}

export interface ParsedWav {
  format: PcmFormat;
  data: Uint8Array;
}

function ascii(b: Uint8Array, o: number, n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += String.fromCharCode(b[o + i]!);
  return s;
}

/** Parse a WAV file (skipping unknown chunks). Returns null when it is not PCM WAV. */
export function parseWav(bytes: Uint8Array): ParsedWav | null {
  if (bytes.length < 12 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE") return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 12;
  let format: PcmFormat | null = null;
  while (o + 8 <= bytes.length) {
    const id = ascii(bytes, o, 4);
    let size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (id === "fmt " && body + 16 <= bytes.length) {
      format = { audioFormat: v.getUint16(body, true), channels: v.getUint16(body + 2, true), sampleRate: v.getUint32(body + 4, true), bitsPerSample: v.getUint16(body + 14, true) };
    } else if (id === "data") {
      // Recorders that were stopped abruptly may leave the size at 0 / 0xFFFFFFFF.
      if (size === 0 || body + size > bytes.length) size = bytes.length - body;
      return format ? { format, data: bytes.subarray(body, body + size) } : null;
    }
    o = body + size + (size & 1);
  }
  return null;
}

export function wavHeader(format: PcmFormat, dataBytes: number): Uint8Array {
  const h = new Uint8Array(44);
  const v = new DataView(h.buffer);
  const put = (o: number, s: string) => { for (let i = 0; i < s.length; i++) h[o + i] = s.charCodeAt(i); };
  const blockAlign = (format.channels * format.bitsPerSample) / 8;
  put(0, "RIFF"); v.setUint32(4, 36 + dataBytes, true); put(8, "WAVE");
  put(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, format.audioFormat, true); v.setUint16(22, format.channels, true);
  v.setUint32(24, format.sampleRate, true); v.setUint32(28, format.sampleRate * blockAlign, true); v.setUint16(32, blockAlign, true);
  v.setUint16(34, format.bitsPerSample, true);
  put(36, "data"); v.setUint32(40, dataBytes, true);
  return h;
}

/**
 * Join WAV segments of the same format into one file. A single segment is
 * returned as is. Returns null if any segment is not PCM WAV or the formats differ.
 */
export function concatWav(segments: Uint8Array[]): Uint8Array | null {
  if (segments.length === 1) return segments[0]!;
  const parsed = segments.map(parseWav);
  if (parsed.some((p) => !p)) return null;
  const first = parsed[0]!.format;
  if (parsed.some((p) => p!.format.sampleRate !== first.sampleRate || p!.format.channels !== first.channels || p!.format.bitsPerSample !== first.bitsPerSample || p!.format.audioFormat !== first.audioFormat)) return null;
  const total = parsed.reduce((n, p) => n + p!.data.length, 0);
  const out = new Uint8Array(44 + total);
  out.set(wavHeader(first, total), 0);
  let o = 44;
  for (const p of parsed) { out.set(p!.data, o); o += p!.data.length; }
  return out;
}

/** PCM payload bytes (0 when not a WAV). */
export function wavDataBytes(bytes: Uint8Array): number {
  return parseWav(bytes)?.data.length ?? Math.max(0, bytes.length - 44);
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(s);
}
