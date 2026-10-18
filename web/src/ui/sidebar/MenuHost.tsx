/**
 * Themed anchored menu (OA:SidebarConversationActionMenu.swift): the screen
 * dims to the app background at 64 % with an even-odd cut-out around the real
 * row (which stays visible, lifted), and a 244 pt menu sits 9 pt below the row
 * — above it when it does not fit — clamped 14 pt from the edges, appearing
 * with scale 0.94 + fade. Tapping the dim dismisses it (0.16 s).
 */
import { useEffect, useState } from "preact/hooks";
import { useApp } from "../context";
import { closeMenu, drag, menu, registerDragPreview, type MenuItem, type MenuSpec } from "./interaction";
import { primeKeyboard } from "./keyboard";
import { IconChat, IconFolderFill } from "../icons";
import { useTextScale } from "../a11y/textsize";
import "./menu.css";

const MENU_W = 244;
const ITEM_H = 50;
const QUICK_H = 62;
const EDGE = 14;
const GAP = 9;

export function MenuHost() {
  const app = useApp();
  const spec = menu.value;
  const [shown, setShown] = useState<MenuSpec | null>(null);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (spec) {
      setShown(spec);
      setClosing(false);
    } else if (shown) {
      setClosing(true);
      const t = setTimeout(() => { setShown(null); setClosing(false); }, 160);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [spec]);

  // Transient menus close when the page changes or the app backgrounds (PAR-004).
  useEffect(() => {
    if (!spec) return;
    const page = app.ui.page.peek();
    const dispose = app.ui.page.subscribe((p) => { if (p !== page) closeMenu(); });
    const off = app.bridge.on("app.state", (e) => { if (e.state !== "active") closeMenu(); });
    return () => { dispose(); off(); };
  }, [spec]);

  return (
    <>
      {shown && <MenuOverlay key={menuKey(shown)} spec={shown} closing={closing || !spec} />}
      <DragPreview />
    </>
  );
}

/** A different menu remounts (its entry animation replays). */
function menuKey(m: MenuSpec): string {
  return `${m.sourceKey ?? m.label ?? "menu"}@${Math.round(m.anchor.top)}`;
}

function MenuOverlay({ spec, closing }: { spec: MenuSpec; closing: boolean }) {
  const vw = innerWidth;
  const vh = innerHeight;
  // Larger text widens the menu (up to the screen) and grows its rows (12pt labels, 10pt quick labels).
  const scale = useTextScale();
  const menuW = Math.min(vw - 2 * EDGE, Math.round(MENU_W * Math.max(1, scale)));
  const itemH = Math.max(ITEM_H, Math.ceil(12 * 1.5 * scale + 18));
  const quickH = Math.max(QUICK_H, Math.ceil(10 * 1.5 * scale + 24 * Math.min(Math.max(scale, 1), 1.5) + 23));
  const height = (spec.quick?.length ? quickH + 1 : 0) + spec.items.length * itemH + Math.max(0, spec.items.length - 1) * 0.5;
  const a = spec.anchor;
  const anchorX = spec.align === "end" ? a.left + a.width - menuW / 2 : a.left + a.width / 2;
  const left = Math.min(Math.max(anchorX - menuW / 2, EDGE), Math.max(vw - EDGE - menuW, EDGE));
  const bottomLimit = vh - EDGE - safeBottom();
  const below = a.top + a.height + GAP;
  const fitsBelow = below + height <= bottomLimit;
  const rawTop = fitsBelow ? below : a.top - GAP - height;
  const top = Math.min(Math.max(rawTop, EDGE + safeTop()), Math.max(bottomLimit - height, EDGE));
  const cut = { x: a.left - 5, y: a.top - 4, w: a.width + 10, h: a.height + 8 };
  const path = spec.cutout
    ? `M0 0H${vw}V${vh}H0Z M${cut.x} ${cut.y}H${cut.x + cut.w}V${cut.y + cut.h}H${cut.x}Z`
    : `M0 0H${vw}V${vh}H0Z`;
  return (
    <div class={`am-overlay${closing ? " closing" : ""}`} role="presentation">
      <svg class="am-dim" width={vw} height={vh} viewBox={`0 0 ${vw} ${vh}`} onClick={closeMenu} aria-hidden="true">
        <path d={path} fill-rule="evenodd" />
      </svg>
      <div
        class="am-menu"
        role="menu"
        aria-label={spec.label ?? "Actions"}
        style={{ left: `${left}px`, top: `${top}px`, width: `${menuW}px`, "--am-item-h": `${itemH}px`, "--am-quick-h": `${quickH}px`, transformOrigin: fitsBelow ? "50% 0" : "50% 100%" }}
      >
        {!!spec.quick?.length && (
          <div class="am-quick">
            {spec.quick.map((q) => <QuickButton key={q.label} item={q} />)}
          </div>
        )}
        {spec.items.map((it, i) => <MenuButton key={it.label} item={it} divider={i > 0} />)}
      </div>
    </div>
  );
}

function activate(item: MenuItem) {
  if (item.disabled) return;
  if (item.wantsKeyboard) primeKeyboard();
  closeMenu();
  item.run();
}

function MenuButton({ item, divider }: { item: MenuItem; divider: boolean }) {
  return (
    <>
      {divider && <div class="am-divider" />}
      <button
        class={`am-item tone-${item.tone ?? (item.destructive ? "error" : "accent")}${item.destructive ? " destructive" : ""}`}
        role="menuitem"
        disabled={item.disabled}
        onClick={() => activate(item)}
      >
        <span class="am-icon">{item.icon}</span>
        <span class="am-label">{item.label}</span>
      </button>
    </>
  );
}

function QuickButton({ item }: { item: MenuItem }) {
  return (
    <button class={`am-quick-item tone-${item.tone ?? "accent"}`} role="menuitem" disabled={item.disabled} onClick={() => activate(item)}>
      <span class="am-icon">{item.icon}</span>
      <span class="am-quick-label">{item.label}</span>
    </button>
  );
}

/** Floating preview 24 pt above the finger while dragging (bubble/folder icon + title). */
function DragPreview() {
  const d = drag.value;
  if (!d) return null;
  return (
    <div class="sb-drag-preview" ref={registerDragPreview} aria-hidden="true">
      <span class="sb-drag-icon">{d.folder ? <IconFolderFill /> : <IconChat />}</span>
      <span class="sb-drag-title">{d.title}</span>
    </div>
  );
}

function cssPx(name: string): number {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name);
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}
const safeTop = () => cssPxVar("--sat");
const safeBottom = () => cssPxVar("--sab");
/** env() vars don't resolve through getPropertyValue; measure them once per call. */
function cssPxVar(name: string): number {
  const direct = cssPx(name);
  if (direct) return direct;
  const probe = document.createElement("div");
  probe.style.cssText = `position:fixed;visibility:hidden;height:var(${name});`;
  document.body.appendChild(probe);
  const h = probe.getBoundingClientRect().height;
  probe.remove();
  return h;
}
