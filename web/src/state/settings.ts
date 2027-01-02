/**
 * User settings (persisted under `settings`). Add a field here with a default,
 * then expose it in a settings section (src/ui/settings/sections.tsx).
 */
import { effect, signal } from "@preact/signals";
import { DEFAULT_THEME, isThemeName, type ThemeName } from "../theme/themes";
import type { Persist } from "./persist";

export interface Settings {
  theme: ThemeName;
  /** Expand thinking blocks by default. */
  expandThinking: boolean;
  /** Expand tool calls by default. */
  expandTools: boolean;
  /** Show every turn's work and every notification instead of folding them (the Work view, TUI Ctrl+I). */
  showTurnWork: boolean;
  /**
   * Folded, show every turn's final response (the Messages view, TUI Ctrl+O,
   * `tui.showAllMessages`); otherwise a conversation with an owner chat opens
   * as the chat: his messages, the replies to them, what the agent sent him.
   */
  showAllMessages: boolean;
  /** Folded history leaves a thin left-edge marker (tap to open that spot). */
  foldMarks: boolean;
  /** Folded look: "gutter" (default) or the earlier "rows" (no UI; kept for comparison). */
  foldStyle: "gutter" | "rows";
  haptics: boolean;
  /** Post a notification when a chat finishes while not on screen (opt-in: enabling asks for permission). */
  notifyOnComplete: boolean;
  /** Censor emails in Accounts, usage and auth text (TUI /hide). */
  hideSensitiveInfo: boolean;
  /** Append "| N tokens" to assistant metadata lines (PAR-116, PAR-329). */
  showTokenCounts: boolean;
  /** The chat the app opens in after a while away (state/home.ts): "" = by use, "last" = where he left off, or a conversation id. */
  opensTo: string;
  /** Text size step (Dynamic Type, PAR-360): see TEXT_SIZES in ui/a11y/textsize.tsx. */
  textSize: number;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: DEFAULT_THEME,
  expandThinking: false,
  expandTools: false,
  showTurnWork: false,
  showAllMessages: false,
  foldMarks: true,
  foldStyle: "gutter",
  haptics: true,
  notifyOnComplete: false,
  hideSensitiveInfo: false,
  showTokenCounts: false,
  opensTo: "",
  textSize: 0,
};

export class SettingsStore {
  readonly value = signal<Settings>(DEFAULT_SETTINGS);

  constructor(private readonly persist: Persist) {}

  hydrate(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const r = raw as Partial<Settings>;
    this.value.value = {
      ...DEFAULT_SETTINGS,
      ...r,
      theme: isThemeName(r.theme) ? r.theme : DEFAULT_SETTINGS.theme,
      opensTo: typeof r.opensTo === "string" ? r.opensTo : DEFAULT_SETTINGS.opensTo,
    };
  }

  update(patch: Partial<Settings>): void {
    this.value.value = { ...this.value.value, ...patch };
    this.persist.schedule("settings", 100, () => this.value.value);
  }

  /** Run `f` now and whenever settings change. */
  watch(f: (s: Settings) => void): () => void {
    return effect(() => f(this.value.value));
  }
}
