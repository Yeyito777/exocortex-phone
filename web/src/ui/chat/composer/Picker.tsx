/**
 * Command / macro / argument / path picker (PAR-198, 199, 202, 235). A
 * bounded panel above the composer (never over its error label) with a real
 * hit region; everywhere else taps pass through. Rows insert only. Touches
 * never take focus from the editor, so the keyboard stays up.
 */
import type { CompletionItem } from "../../../commands/macros";
import { IconClose } from "../../icons";

export interface PickerProps {
  items: readonly CompletionItem[];
  /** Items split for the Commands/Macros tabs (empty macro list = no tabs). */
  commands: readonly CompletionItem[];
  macros: readonly CompletionItem[];
  showMacros: boolean;
  onTab(macros: boolean): void;
  /** What is being completed: "Commands", "Macros", "Files" or the argument's name (commands/syntax.ts completionHeading). */
  title: string;
  /** Typed words already complete (shown once in the header, dropped from rows). */
  prefix: string;
  hint: { text: string; warning: boolean } | null;
  height: number;
  loading?: boolean;
  onSelect(item: CompletionItem): void;
  onDismiss(): void;
}

const keepFocus = (e: Event) => e.preventDefault();

export function Picker(p: PickerProps) {
  const tabs = p.commands.length > 0 && p.macros.length > 0;
  const visible = tabs ? (p.showMacros ? p.macros : p.commands) : p.items;
  const label = (item: CompletionItem) => {
    const name = item.name;
    return p.prefix && name.toLowerCase().startsWith(`${p.prefix.toLowerCase()} `) ? name.slice(p.prefix.length + 1) : name;
  };
  return (
    <div class="picker" role="listbox" aria-label="Commands and macros" style={{ height: `${p.height}px` }}
      onPointerDown={keepFocus} onMouseDown={keepFocus}>
      <div class="picker-head">
        {tabs ? (
          <>
            <button class={`picker-tab${!p.showMacros ? " on" : ""}`} aria-selected={!p.showMacros} onClick={() => p.onTab(false)}>
              Commands <span class="picker-count">{p.commands.length}</span>
            </button>
            <button class={`picker-tab${p.showMacros ? " on" : ""}`} aria-selected={p.showMacros} onClick={() => p.onTab(true)}>
              Macros <span class="picker-count">{p.macros.length}</span>
            </button>
          </>
        ) : (
          <span class="picker-title">
            <span class="picker-title-text">{p.title}</span>
            {visible.length > 0 && <span class="picker-count">{visible.length}</span>}
            {p.prefix && <span class="picker-prefix">{p.prefix}</span>}
            {p.loading && <span class="spinner picker-spinner" />}
          </span>
        )}
        <button class="picker-close" aria-label="Dismiss command suggestions" onClick={p.onDismiss}><IconClose /></button>
      </div>
      <div class="picker-list" key={`${p.prefix}:${tabs && p.showMacros ? "m" : "c"}`}>
        {visible.map((item) => (
          <button
            class="picker-row"
            role="option"
            aria-label={`${item.name}, ${item.desc}`}
            aria-description="Insert into prompt. Does not run or send."
            onClick={() => p.onSelect(item)}
          >
            <span class="picker-row-text">
              <span class="picker-name">{label(item)}</span>
              {item.desc && <span class="picker-desc">{item.desc}</span>}
            </span>
            <span class="picker-insert" aria-hidden="true">↖</span>
          </button>
        ))}
        {p.hint && <div class={`picker-hint${p.hint.warning ? " warning" : ""}`}>{p.hint.text}</div>}
      </div>
    </div>
  );
}
