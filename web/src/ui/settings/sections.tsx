/**
 * Settings building blocks (`Field`, `SwitchRow`, `Toggle`) and the built-in
 * Appearance section. Feature sections register through ./registry.ts.
 */
import type { ComponentChildren } from "preact";
import { useApp } from "../context";
import { THEMES, type ThemeName } from "../../theme/themes";
import type { Settings } from "../../state/settings";
import { IconCheck, IconCopy } from "../icons";
import { registerSettingsSection } from "./registry";

export { registerSettingsSection };

// ── building blocks ─────────────────────────────────────────────────

export function Field({ label, value, mono, copy }: { label: string; value: string; mono?: boolean; copy?: boolean }) {
  const app = useApp();
  return (
    <div class="field">
      <div class="field-label eyebrow">{label}</div>
      <div class={`field-value${mono ? " mono" : ""} selectable`}>
        <span>{value}</span>
        {copy && <button class="field-copy" aria-label={`Copy ${label}`} onClick={() => app.copy(value)}><IconCopy /></button>}
      </div>
    </div>
  );
}

/** iOS-style switch row with its own action (permission prompts etc.). */
export function SwitchRow({ label, detail, on, onToggle, disabled }: { label: string; detail?: ComponentChildren; on: boolean; onToggle(): void; disabled?: boolean }) {
  return (
    <button type="button" class="toggle-row" role="switch" aria-checked={on} disabled={disabled} onClick={onToggle}>
      <span class="toggle-text">
        <span>{label}</span>
        {detail && <span class="meta">{detail}</span>}
      </span>
      <span class={`switch${on ? " on" : ""}`}><span /></span>
    </button>
  );
}

/** A switch bound to one boolean setting. */
export function Toggle({ label, detail, k }: { label: string; detail?: string; k: keyof Settings }) {
  const app = useApp();
  const on = !!app.settings.value.value[k];
  return <SwitchRow label={label} {...(detail ? { detail } : {})} on={on} onToggle={() => { app.haptic("selection"); app.settings.update({ [k]: !on } as Partial<Settings>); }} />;
}

// ── built-in sections ───────────────────────────────────────────────

function Appearance() {
  const app = useApp();
  const current = app.settings.value.value.theme;
  return (
    <>
      <div class="theme-grid">
        {(Object.keys(THEMES) as ThemeName[]).map((name) => {
          const t = THEMES[name];
          return (
            <button class={`theme-card${current === name ? " selected" : ""}`} onClick={() => { app.haptic("selection"); app.settings.update({ theme: name }); }}
              style={{ background: t.palette.appBackground, borderColor: current === name ? t.palette.accent : undefined }}>
              <span class="theme-swatches">
                {[t.palette.accent, t.palette.secondaryAccent, t.palette.surfaceBackground].map((c) => <span style={{ background: c }} />)}
              </span>
              <span class="theme-name" style={{ color: t.palette.text }}>{t.label}{current === name && <IconCheck />}</span>
              <span class="theme-summary" style={{ color: t.palette.muted }}>{t.summary}</span>
            </button>
          );
        })}
      </div>
      <Toggle label="Expand thinking" detail="Show reasoning open by default" k="expandThinking" />
      <Toggle label="Expand tool calls" detail="Show tool output open by default" k="expandTools" />
      <Toggle label="Every reply" detail="Replies to wakes, mail and subagents too, not only the chat with you" k="showAllMessages" />
      <Toggle label="Show all work" detail="Every turn's tool calls and every notification, not just the replies" k="showTurnWork" />
      <Toggle label="Fold markers" detail="A thin mark at the left edge where work is folded; tap it to open that spot" k="foldMarks" />
      <Toggle label="Haptics" k="haptics" />
    </>
  );
}

registerSettingsSection({ id: "appearance", title: "Appearance", order: 10, Component: Appearance });
