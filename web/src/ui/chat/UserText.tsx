/** User messages use the same file chips before and after delivery. */
import { IconDoc } from "../icons";
import { openReader } from "../reader";
import { formatBytes, splitUserText } from "./fileenvelope";
import { messageVoice } from "../../state/voice-notes";
import type { VoiceNote } from "../../daemon/protocol/messages";
import { VoiceBody } from "../media/VoiceNote";

export function UserText({ text, voice, showEmpty = false }: { text: string; voice?: VoiceNote[]; showEmpty?: boolean }) {
  if (messageVoice(text, { voice }).length) return <VoiceBody text={text} {...(voice ? { voice } : {})} />;
  const parts = splitUserText(text);
  if (!parts.length && showEmpty) return <div class="bubble-text muted">(empty message)</div>;
  return <>{parts.map((p, i) => p.kind === "text"
    ? <div class="bubble-text" key={i}>{p.text}</div>
    : <FileChip key={i} name={p.name} size={p.sizeBytes} truncated={p.truncated} body={p.body} />)}</>;
}

function FileChip({ name, size, truncated, body }: { name: string; size: number; truncated: boolean; body: string }) {
  return (
    <button class="file-chip" onClick={(e) => { e.stopPropagation(); openReader({ title: `${name} · extracted text`, text: body }); }}
      aria-label={`Attached file ${name}, ${formatBytes(size)}${truncated ? ", truncated" : ""}`}
      aria-describedby="file-chip-hint">
      <span class="file-icon"><IconDoc /></span>
      <span class="file-text">
        <span class="file-name">{name}</span>
        <span class="file-size meta">{formatBytes(size)}{truncated && <span class="warning-text"> · truncated</span>}</span>
      </span>
      <span class="sr-only" id="file-chip-hint">Opens the extracted text sent to the model, not the original file.</span>
    </button>
  );
}
