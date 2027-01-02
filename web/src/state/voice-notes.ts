/**
 * Voice messages already sent (Exocortex docs/daemon-ipc.md `voiceClips`): the
 * message's text holds `[voice:<id>]`, the daemon holds the recording. Each
 * note keeps what its player shows, its words once transcribed, and the audio
 * of the ones played or sent from this page.
 */
import { signal, type Signal } from "@preact/signals";
import type { EventOf } from "../daemon/types";
import { VOICE_MARKER, voiceIds, voiceMarker, type VoiceNote } from "../daemon/protocol/messages";
import { adpcmVoiceWav, pcmVoiceWav, readVoiceWav, voiceLevels, voiceMs, type VoiceAudio } from "../daemon/protocol/voice-audio";
import { base64ToBytes, bytesToBase64 } from "../util/wav";
import type { App } from "./app";
import type { ComposerAttachment, VoiceItem } from "./attachments";

/** Recordings kept in memory; an older one comes from the daemon again. */
const MAX_AUDIO = 12;

export interface NoteState {
  ms: number;
  levels: string;
  words?: string;
}

/** Words by clip id. Page-wide, so copied, quoted and searched text reads like the message on screen. */
const spoken = new Map<string, Signal<string | undefined>>();

function wordsFor(id: string): Signal<string | undefined> {
  let s = spoken.get(id);
  if (!s) spoken.set(id, (s = signal<string | undefined>(undefined)));
  return s;
}

/** A message's text with each recording's words in its place (none while they are not known). */
export function voiceWords(text: string, missing = ""): string {
  if (!text.includes("[voice:")) return text;
  return text.replace(VOICE_MARKER, (_, id: string) => wordsFor(id).value ?? missing).trim();
}

/** The clips in a message: named by its history entry, else by its own text. */
export function messageVoice(text: string, metadata?: { voice?: VoiceNote[] } | null): string[] {
  return metadata?.voice?.length ? metadata.voice.map((v) => v.id) : voiceIds(text);
}

/** History shows a recording's words in the text; the prompt itself kept the marker. */
export function sameSentText(sent: string, entry: { text: string; metadata?: { voice?: VoiceNote[] } | null }): boolean {
  const ids = voiceIds(sent);
  return sent === entry.text || (ids.length > 0 && ids.join() === (entry.metadata?.voice ?? []).map((v) => v.id).join());
}

/** A finished recording as an attachment: a quarter of the PCM bytes, ready for the wire and for a later retry. */
export function voiceItem(id: string, audio: VoiceAudio): VoiceItem {
  const wav = adpcmVoiceWav(audio);
  return { id, kind: "voice", name: "Voice message", base64: bytesToBase64(wav), sizeBytes: wav.length, ms: voiceMs(audio), levels: voiceLevels(audio) };
}

/** The uploads a message's text names. */
export function voiceClips(text: string, attachments: readonly ComposerAttachment[] = []): { voiceClips?: { id: string; base64: string }[] } {
  const clips = attachments.filter((a): a is VoiceItem => a.kind === "voice" && text.includes(voiceMarker(a.id)));
  return clips.length ? { voiceClips: clips.map(({ id, base64 }) => ({ id, base64 })) } : {};
}

export class VoiceNotes {
  private readonly notes = new Map<string, Signal<NoteState | undefined>>();
  private readonly audio = new Map<string, string>();
  private readonly asked = new Set<string>();
  /** The note in the player. `at` is 0…1. */
  readonly player = signal<{ id: string; state: "loading" | "playing" | "paused"; at: number } | null>(null);
  private element: HTMLAudioElement | null = null;
  private url: string | null = null;
  private frame = 0;

  constructor(private readonly app: App) {}

  note(id: string): Signal<NoteState | undefined> {
    let s = this.notes.get(id);
    if (!s) this.notes.set(id, (s = signal<NoteState | undefined>(undefined)));
    return s;
  }

  words(id: string): string | undefined {
    return wordsFor(id).value;
  }

  /** Show these players without asking the daemon (a history entry's, or a recording made here). */
  remember(notes: readonly (VoiceNote & { base64?: string })[]): void {
    for (const { id, ms, levels, base64 } of notes) {
      const s = this.note(id);
      if (!s.peek()) s.value = { ms, levels };
      if (base64) this.keepAudio(id, base64);
    }
  }

  rememberItems(items: readonly ComposerAttachment[]): void {
    this.remember(items.filter((a): a is VoiceItem => a.kind === "voice"));
  }

  private keepAudio(id: string, base64: string): void {
    this.audio.delete(id);
    this.audio.set(id, base64);
    while (this.audio.size > MAX_AUDIO) this.audio.delete(this.audio.keys().next().value!);
  }

  /** A message back in the composer: its words to edit, or the recording itself while there are none. */
  toDraft(text: string): { text: string; items: VoiceItem[] } {
    const items = voiceIds(text).flatMap((id): VoiceItem[] => {
      const note = this.note(id).peek();
      const base64 = this.audio.get(id);
      return wordsFor(id).peek() !== undefined || !note || !base64 ? []
        : [{ id, kind: "voice", name: "Voice message", base64, sizeBytes: Math.floor(base64.length * 0.75), ms: note.ms, levels: note.levels }];
    });
    return { text: voiceWords(text), items };
  }

  onTranscript(e: EventOf<"voice_transcript">): void {
    wordsFor(e.id).value = e.text;
  }

  /** A live message names its recordings only: ask once for what this page doesn't know. */
  want(id: string): void {
    if (this.app.client.status.peek() !== "ready" || !this.app.client.voiceMessages) return;
    if (wordsFor(id).peek() === undefined && !this.asked.has(id)) {
      this.asked.add(id);
      if (!this.app.client.send({ type: "get_voice_transcript", id })) this.asked.delete(id);
    }
    if (!this.note(id).peek() && !this.asked.has(`clip:${id}`)) {
      this.asked.add(`clip:${id}`);
      void this.fetch(id).catch(() => this.asked.delete(`clip:${id}`));
    }
  }

  private async fetch(id: string): Promise<string> {
    const clip = await this.app.client.request<EventOf<"voice_clip">>({ type: "get_voice_clip", id },
      { timeoutMs: 60_000, accept: (e) => e.type === "voice_clip" });
    this.remember([clip]);
    return clip.base64;
  }

  /** ▶ / ⏸ on a note. Another note's playback stops. */
  async toggle(id: string): Promise<void> {
    const cur = this.player.peek();
    if (cur?.id === id && this.element) {
      if (cur.state === "playing") this.element.pause();
      else if (cur.state === "paused") await this.element.play().catch(() => this.stop());
      return;
    }
    if (cur?.id === id) return this.stop();
    this.stop();
    this.player.value = { id, state: "loading", at: 0 };
    const mine = () => this.player.peek()?.id === id;
    try {
      const base64 = this.audio.get(id) ?? await this.fetch(id);
      if (!mine()) return;
      const wav = readVoiceWav(base64ToBytes(base64));
      if (!wav) throw new Error("This recording can't be played.");
      this.url = URL.createObjectURL(new Blob([pcmVoiceWav(wav) as Uint8Array<ArrayBuffer>], { type: "audio/wav" }));
      const el = this.element = new Audio(this.url);
      const ms = voiceMs(wav);
      const at = () => Math.min(1, el.currentTime * 1000 / Math.max(1, ms));
      const tick = () => {
        if (this.element !== el || el.paused) return;
        this.player.value = { id, state: "playing", at: at() };
        this.frame = requestAnimationFrame(tick);
      };
      el.onplaying = tick;
      el.onpause = () => { if (this.element === el && !el.ended) this.player.value = { id, state: "paused", at: at() }; };
      el.onended = () => { if (this.element === el) this.stop(); };
      await el.play();
    } catch (err) {
      if (!mine()) return;
      this.stop();
      this.app.ui.toast(err instanceof Error ? err.message : String(err), "warning");
    }
  }

  /** Move the playing note (0…1). */
  seek(id: string, at: number): void {
    const el = this.element;
    if (!el || this.player.peek()?.id !== id || !Number.isFinite(el.duration)) return;
    el.currentTime = at * el.duration;
    this.player.value = { ...this.player.peek()!, at };
  }

  stop(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    const el = this.element;
    this.element = null;
    el?.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.player.value = null;
  }
}
