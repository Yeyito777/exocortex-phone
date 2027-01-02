/**
 * A voice message's player (▶, its waveform, its length) and, under it, its
 * words once the daemon has them. The same one draws a message on its way, a
 * delivered one, and a recording waiting in the composer.
 */
import { useEffect, useState } from "preact/hooks";
import { messageVoice, voiceWords } from "../../state/voice-notes";
import type { VoiceNote } from "../../daemon/protocol/messages";
import { useApp } from "../context";
import { IconPause, IconPlay } from "../icons";
import { formatClock } from "./ComposerMedia";
import "./media.css";

const FLAT = "1".repeat(40);

export function VoicePlayer({ id }: { id: string }) {
  const app = useApp();
  const note = app.voiceNotes.note(id).value;
  const player = app.voiceNotes.player.value;
  const mine = player?.id === id ? player : null;
  const ready = app.client.status.value === "ready";
  useEffect(() => { if (!note) app.voiceNotes.want(id); }, [id, !note, ready]);
  const levels = note?.levels || FLAT;
  const ms = note?.ms ?? 0;
  const bars = [...levels].map((c, i) => <span key={i} style={{ height: `${3 + parseInt(c, 36) / 35 * 21}px` }} />);
  const toggle = (e: Event) => { e.stopPropagation(); app.haptic("selection"); void app.voiceNotes.toggle(id); };
  const seek = (e: MouseEvent) => {
    if (!mine || mine.state === "loading") return toggle(e);
    e.stopPropagation();
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    app.voiceNotes.seek(id, Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)));
  };
  return (
    <div class="voice-note">
      <button class="voice-play" aria-label={mine?.state === "playing" ? "Pause voice message" : `Play voice message, ${formatClock(ms)}`} onClick={toggle}>
        {mine?.state === "loading" ? <span class="spinner" /> : mine?.state === "playing" ? <IconPause /> : <IconPlay />}
      </button>
      <button class="voice-wave" tabIndex={-1} aria-hidden="true" onClick={seek}>
        <span class="voice-bars">{bars}</span>
        {mine && <span class="voice-bars played" style={{ clipPath: `inset(0 ${(1 - mine.at) * 100}% 0 0)` }}>{bars}</span>}
      </button>
      <span class="voice-time">{formatClock(mine && mine.at > 0 ? mine.at * ms : ms)}</span>
    </div>
  );
}

/** What the daemon stores when there are none: the player says enough. */
const NO_WORDS = /\[(Transcription unavailable|No speech detected|Recording unavailable)\]/g;
/** More of the words than this folds: his own voice message should not push the answer away. */
const FOLD_CHARS = 180;

/** The players of a message's recordings and what was said; null for a message without any. */
export function VoiceBody({ text, voice }: { text: string; voice?: VoiceNote[] }) {
  const app = useApp();
  const ids = messageVoice(text, { voice });
  const [open, setOpen] = useState(false);
  useEffect(() => { if (voice?.length) app.voiceNotes.remember(voice); }, [voice]);
  const unknown = voice?.length ? "" : ids.filter((id) => app.voiceNotes.words(id) === undefined).join();
  const ready = app.client.status.value === "ready";
  // Words that don't come by themselves (sent from elsewhere, or a reconnect in between) are asked for.
  useEffect(() => {
    if (!unknown || !ready) return;
    const timer = setTimeout(() => { for (const id of unknown.split(",")) app.voiceNotes.want(id); }, 1500);
    return () => clearTimeout(timer);
  }, [unknown, ready]);
  const words = voiceWords(text).replace(NO_WORDS, "").trim();
  const long = words.length > FOLD_CHARS;
  return (
    <>
      {ids.map((id) => <VoicePlayer key={id} id={id} />)}
      {words && (long
        ? <button class={`voice-words${open ? " open" : ""}`} aria-expanded={open} onClick={(e) => { e.stopPropagation(); setOpen(!open); }}>{words}</button>
        : <div class="voice-words open">{words}</div>)}
    </>
  );
}
