/**
 * Navigation + view state that must survive a reload (hot update): current
 * page, open chat, per-chat scroll anchors, expanded folders. Persisted under `ui`.
 */
import { computed, signal } from "@preact/signals";
import type { EffortLevel, ProviderId } from "../daemon/types";
import type { Persist } from "./persist";

export type Page = "settings" | "sidebar" | "chat";
export const PAGES: readonly Page[] = ["settings", "sidebar", "chat"];

/** Where the reader was: following the tail, or a message key + pixel offset from the viewport top. */
export type ScrollAnchor = { bottom: true } | { bottom?: false; key: string; offset: number };

export interface UiSnapshot {
  page: Page;
  openConvId: string | null;
  /** Folder of the unsent new chat (when openConvId is null). */
  newChatFolderId: string | null;
  anchors: Record<string, ScrollAnchor>;
  expanded: string[];
  /** The pinned chats his last messages went to (state/home.ts). */
  wrote: string[];
  savedAt: number;
}

export interface Toast {
  id: number;
  text: string;
  level: "info" | "warning" | "error";
}

export class UiStore {
  /** A deferred link or notification can open only until the next navigation. */
  navigationRevision = 0;
  readonly page = signal<Page>("sidebar");
  /** Bumps when something asks for a page, also the one `page` already names (a swipe away not settled yet). */
  readonly pageRequest = signal(0);
  /** The next page change shows at once instead of sliding there (the Pager takes it). */
  jump = false;
  readonly openConvId = signal<string | null>(null);
  readonly newChatFolderId = signal<string | null>(null);
  /**
   * Model selection for the next new chat (null = daemon defaults). A model
   * picker for new chats writes this; e2e tests use it to pick the cheapest model.
   */
  readonly newChatModel = signal<{ provider: ProviderId; model: string; effort?: EffortLevel } | null>(null);
  /** Bumps whenever the user starts a fresh new-chat draft (composer remount/focus). */
  readonly newChatRevision = signal(0);
  readonly anchors = new Map<string, ScrollAnchor>();
  readonly toasts = signal<readonly Toast[]>([]);
  /** Touches currently down anywhere (used to defer reloads / layout jumps). */
  readonly touching = signal(false);
  readonly composerFocused = signal(false);
  readonly composerComposing = signal(false);
  readonly keyboard = signal({ visible: false, height: 0, duration: 0.25, curve: "ease" });
  /** Overlay sheets (OverlayHost) and the image viewer report themselves separately. */
  readonly sheetsOpen = signal(false);
  readonly viewerOpen = signal(false);
  /** Anything modal on screen: hot updates, long-press menus and goal toasts wait. */
  readonly sheetOpen = computed(() => this.sheetsOpen.value || this.viewerOpen.value);
  /** The pager is between pages (swipe or programmatic transition in progress). */
  readonly paging = signal(false);
  /** The Detail view (TUI Ctrl+Shift+I): every turn's work with its tool output open. Per conversation, not saved. */
  readonly toolOutput = signal(false);
  private toastSeq = 0;

  constructor(private readonly persist: Persist, private readonly expanded: () => string[], private readonly wrote: () => readonly string[] = () => []) {}

  hydrate(s: Partial<UiSnapshot> | null): void {
    if (!s) return;
    if (s.page === "settings" || s.page === "sidebar" || s.page === "chat") this.page.value = s.page;
    this.openConvId.value = typeof s.openConvId === "string" ? s.openConvId : null;
    this.newChatFolderId.value = typeof s.newChatFolderId === "string" ? s.newChatFolderId : null;
    for (const [k, v] of Object.entries(s.anchors ?? {})) this.anchors.set(k, v);
  }

  snapshot(): UiSnapshot {
    const anchors: Record<string, ScrollAnchor> = {};
    // Keep the 20 most recent anchors (Map preserves insertion order; setAnchor re-inserts).
    const entries = [...this.anchors.entries()].slice(-20);
    for (const [k, v] of entries) anchors[k] = v;
    return {
      page: this.page.value,
      openConvId: this.openConvId.value,
      newChatFolderId: this.newChatFolderId.value,
      anchors,
      expanded: this.expanded(),
      wrote: [...this.wrote()],
      savedAt: Date.now(),
    };
  }

  save(delayMs = 300): void {
    this.persist.schedule("ui", delayMs, () => this.snapshot());
  }

  setAnchor(convId: string, anchor: ScrollAnchor): void {
    this.anchors.delete(convId);
    this.anchors.set(convId, anchor);
    this.save(600);
  }

  toast(text: string, level: Toast["level"] = "info", ms = 3500): void {
    const t: Toast = { id: ++this.toastSeq, text, level };
    this.toasts.value = [...this.toasts.value.slice(-2), t];
    setTimeout(() => { this.toasts.value = this.toasts.value.filter((x) => x.id !== t.id); }, ms);
  }
}
