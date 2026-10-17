/**
 * Sidebar interaction state: the anchored action menu (long press, header "…")
 * and drag-to-move (OA:SidebarView.swift begin/update/finishConversationInteraction).
 *
 * High-frequency drag position never goes through signals: the preview is
 * moved directly and drop targets are re-evaluated per move / auto-scroll
 * frame with `elementFromPoint`, so rows re-render only when the *target*
 * changes (PAR-089).
 */
import { signal } from "@preact/signals";
import type { VNode } from "preact";
import type { App } from "../../state/app";
import { isWithinFolder, itemRef, type ItemKey } from "../../state/sidebar-model";

export interface Rect { left: number; top: number; width: number; height: number }

export interface MenuItem {
  label: string;
  icon?: VNode;
  /** Icon colour token, e.g. "accent", "warning", "error". */
  tone?: "accent" | "warning" | "error" | "success" | "muted" | "secondary-accent";
  destructive?: boolean;
  disabled?: boolean;
  /** Opens a sheet with a text field: prime the keyboard inside the tap. */
  wantsKeyboard?: boolean;
  run(): void;
}

export interface MenuSpec {
  anchor: Rect;
  /** Dim everything except the anchor (row long press); otherwise a plain dim. */
  cutout: boolean;
  /** Up to three compact actions in a row above the list. */
  quick?: MenuItem[];
  items: MenuItem[];
  /** The row it belongs to (drawn lifted). */
  sourceKey?: ItemKey;
  /** Horizontal alignment to the anchor. */
  align?: "center" | "end";
  label?: string;
}

export const menu = signal<MenuSpec | null>(null);

export function openMenu(spec: MenuSpec): void {
  menu.value = spec;
}

export function closeMenu(): void {
  menu.value = null;
}

// ── drag ────────────────────────────────────────────────────────────

export type DropTarget =
  | { kind: "folder"; id: string }
  | { kind: "reorder"; key: ItemKey; edge: "before" | "after" };

export interface DragState {
  key: ItemKey;
  title: string;
  folder: boolean;
  target: DropTarget | null;
}

export const drag = signal<DragState | null>(null);

const EDGE_ZONE = 76;
const MAX_SPEED = 1240;

interface DragRuntime {
  app: App;
  list: HTMLElement | null;
  preview: HTMLElement | null;
  x: number;
  y: number;
  velocity: number;
  raf: number;
  lastT: number;
}

let rt: DragRuntime | null = null;

export function registerDragPreview(el: HTMLElement | null): void {
  if (rt) rt.preview = el;
  if (el && rt) placePreview();
}

/** Turn the held row into a drag (menu closes, floating preview appears). */
export function beginDrag(app: App, key: ItemKey, title: string, list: HTMLElement | null, x: number, y: number): void {
  closeMenu();
  rt = { app, list, preview: null, x, y, velocity: 0, raf: 0, lastT: 0 };
  drag.value = { key, title, folder: key.startsWith("f:"), target: null };
  retarget();
}

export function moveDrag(x: number, y: number): void {
  if (!rt) return;
  rt.x = x;
  rt.y = y;
  placePreview();
  retarget();
  updateAutoScroll();
}

/** Drop: apply the move optimistically in the same frame the preview disappears. */
export function endDrag(): void {
  const r = rt;
  const d = drag.peek();
  stopDrag();
  if (!r || !d?.target) return;
  const app = r.app;
  const t = d.target;
  if (t.kind === "folder") {
    app.sidebar.toggleFolder(t.id, true);
    void app.sidebarActions.moveItems([d.key], t.id);
    return;
  }
  const target = itemRef(t.key);
  const sb = app.sidebar;
  const parent = t.key.startsWith("c:") ? sb.conversations.peek().get(target.id)?.folderId ?? null : sb.folders.peek().get(target.id)?.parentId ?? null;
  const parentId = parent && sb.folders.peek().has(parent) ? parent : null;
  if (t.edge === "before") {
    void app.sidebarActions.moveItems([d.key], parentId, target, { preservePinned: true });
    return;
  }
  // "After X" = before X's next sibling in the same pinned group, else the bottom of that group.
  const siblings = (sb.children.peek().get(parentId) ?? []).filter((i) => `${i.type === "folder" ? "f" : "c"}:${i.id}` !== d.key);
  const idx = siblings.findIndex((i) => `${i.type === "folder" ? "f" : "c"}:${i.id}` === t.key);
  const pinned = (i: (typeof siblings)[number]) => (i.type === "folder" ? i.folder.pinned : i.conv.pinned);
  const next = idx >= 0 ? siblings[idx + 1] : undefined;
  if (next && pinned(next) === pinned(siblings[idx]!)) {
    void app.sidebarActions.moveItems([d.key], parentId, { type: next.type, id: next.id }, { preservePinned: true });
  } else {
    void app.sidebarActions.moveItems([d.key], parentId, undefined, { preservePinned: true, placement: "bottom" });
  }
}

export function cancelDrag(): void {
  stopDrag();
}

function stopDrag(): void {
  if (rt?.raf) cancelAnimationFrame(rt.raf);
  rt = null;
  drag.value = null;
}

function placePreview(): void {
  if (!rt?.preview) return;
  const w = innerWidth;
  const h = innerHeight;
  // 24 pt above the finger, clamped inside the screen.
  const x = Math.min(Math.max(rt.x, 92), Math.max(w - 92, 92));
  const y = Math.min(Math.max(rt.y - 24, 34), Math.max(h - 34, 34));
  rt.preview.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
}

function retarget(): void {
  if (!rt) return;
  const d = drag.peek();
  if (!d) return;
  const next = hitTarget(rt.app, d, rt.x, rt.y);
  const cur = d.target;
  const same = (!cur && !next) || (cur && next && cur.kind === next.kind
    && (cur.kind === "folder" ? cur.id === (next as typeof cur).id : cur.key === (next as typeof cur).key && cur.edge === (next as typeof cur).edge));
  if (same) return;
  drag.value = { ...d, target: next };
  if (next) rt.app.haptic("selection");
}

function hitTarget(app: App, d: DragState, x: number, y: number): DropTarget | null {
  const el = document.elementFromPoint(x, y);
  const row = el instanceof Element ? (el.closest("[data-sb-key]") as HTMLElement | null) : null;
  if (!row) return null;
  const key = row.dataset.sbKey as ItemKey;
  if (!key || key === d.key) return null;
  const sb = app.sidebar;
  const maps = { conversations: sb.conversations.peek(), folders: sb.folders.peek() };
  const source = itemRef(d.key);
  const sourceParent = source.type === "conversation" ? maps.conversations.get(source.id)?.folderId ?? null : maps.folders.get(source.id)?.parentId ?? null;
  const sourcePinned = source.type === "conversation" ? maps.conversations.get(source.id)?.pinned : maps.folders.get(source.id)?.pinned;
  if (key.startsWith("f:")) {
    const fid = key.slice(2);
    // Not the current folder, not itself or below itself.
    if (fid === sourceParent) return null;
    if (source.type === "folder" && isWithinFolder(maps, source.id, fid)) return null;
    const r = row.getBoundingClientRect();
    if (y < r.top - 5 || y > r.bottom + 5) return null;
    return { kind: "folder", id: fid };
  }
  // Reorder among rows of the same pinned group, never while searching.
  if (sb.search.peek().trim()) return null;
  const conv = maps.conversations.get(key.slice(2));
  if (!conv || conv.pinned !== sourcePinned) return null;
  if (source.type === "folder" && conv.folderId && isWithinFolder(maps, source.id, conv.folderId)) return null;
  const r = row.getBoundingClientRect();
  return { kind: "reorder", key, edge: y < r.top + r.height / 2 ? "before" : "after" };
}

/** Edge auto-scroll: 76 px zones, up to 1240 px/s eased by proximity^1.45, per frame. */
function updateAutoScroll(): void {
  if (!rt?.list) return;
  const r = rt.list.getBoundingClientRect();
  const y = rt.y - r.top;
  let v = 0;
  if (y < EDGE_ZONE) v = -MAX_SPEED * Math.pow(Math.min(Math.max((EDGE_ZONE - y) / EDGE_ZONE, 0), 1), 1.45);
  else if (y > r.height - EDGE_ZONE) v = MAX_SPEED * Math.pow(Math.min(Math.max((y - (r.height - EDGE_ZONE)) / EDGE_ZONE, 0), 1), 1.45);
  rt.velocity = v;
  if (Math.abs(v) > 0.5 && !rt.raf) {
    rt.lastT = performance.now();
    rt.raf = requestAnimationFrame(tick);
  }
}

function tick(now: number): void {
  if (!rt) return;
  rt.raf = 0;
  const list = rt.list;
  if (!list || Math.abs(rt.velocity) <= 0.5) return;
  const dt = Math.min(Math.max((now - rt.lastT) / 1000, 1 / 120), 1 / 30);
  rt.lastT = now;
  const max = Math.max(0, list.scrollHeight - list.clientHeight);
  const next = Math.min(Math.max(list.scrollTop + rt.velocity * dt, 0), max);
  if (Math.abs(next - list.scrollTop) > 0.01) {
    list.scrollTop = next;
    // Rows move under a resting finger: re-evaluate the target every frame.
    retarget();
  }
  rt.raf = requestAnimationFrame(tick);
}
