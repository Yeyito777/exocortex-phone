/** Settings → "Text & transcript": text size (Dynamic Type, PAR-360) and metadata token counts (PAR-329). */
import { useApp } from "../context";
import { registerSettingsSection, Toggle } from "../settings/sections";
import { DEFAULT_TEXT_STEP, TEXT_SIZES } from "./textsize";

function TextAndTranscript() {
  const app = useApp();
  const step = app.settings.value.value.textSize ?? 0;
  const index = Math.max(0, Math.min(TEXT_SIZES.length - 1, DEFAULT_TEXT_STEP + step));
  const set = (i: number) => {
    const next = Math.max(0, Math.min(TEXT_SIZES.length - 1, i));
    if (next === index) return;
    app.haptic("selection");
    app.settings.update({ textSize: next - DEFAULT_TEXT_STEP });
  };
  return (
    <>
      <div class="textsize-row">
        <span class="toggle-text"><span>Text size</span><span class="meta">{TEXT_SIZES[index]!.label}</span></span>
        <span class="textsize-controls">
          <button class="textsize-btn small-a" aria-label="Smaller text" disabled={index === 0} onClick={() => set(index - 1)}>A</button>
          <input
            class="textsize-slider"
            type="range"
            min={0}
            max={TEXT_SIZES.length - 1}
            step={1}
            value={index}
            aria-label="Text size"
            aria-valuetext={TEXT_SIZES[index]!.label}
            onInput={(e) => set(Number((e.target as HTMLInputElement).value))}
          />
          <button class="textsize-btn big-a" aria-label="Larger text" disabled={index === TEXT_SIZES.length - 1} onClick={() => set(index + 1)}>A</button>
        </span>
      </div>
      <div class="textsize-sample" aria-hidden="true">The quick brown fox · <code>tok/s</code></div>
      <Toggle label="Show token counts" detail="Adds “| N tokens” to response metadata" k="showTokenCounts" />
    </>
  );
}

registerSettingsSection({ id: "text", title: "Text & transcript", order: 12, Component: TextAndTranscript });
