/**
 * Three horizontally paged screens (settings | sidebar | chat) using native
 * scroll-snap, so paging has iOS's own physics and direction locking. Pages
 * stay mounted: swiping never rebuilds the transcript or composer.
 */
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { useApp } from "./context";
import { PAGES, type Page } from "../state/ui";
import { closeAllOverlays } from "./overlay/overlay";

export function Pager({ children }: { children: [ComponentChildren, ComponentChildren, ComponentChildren] }) {
  const app = useApp();
  const ref = useRef<HTMLDivElement>(null);
  const programmatic = useRef(false);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragging = useRef(false);
  const page = app.ui.page.value;

  const indexOf = (p: Page) => PAGES.indexOf(p);

  // Initial position before first paint (no visible jump on boot/reload).
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.scrollLeft = indexOf(app.ui.page.peek()) * el.clientWidth;
  }, []);

  // Programmatic page changes (tap a chat, back buttons).
  useEffect(() => {
    const el = ref.current;
    if (!el || dragging.current) return;
    const target = indexOf(page) * el.clientWidth;
    if (Math.abs(el.scrollLeft - target) < 2) return;
    programmatic.current = true;
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ left: target, behavior: reduce ? "auto" : "smooth" });
  }, [page]);

  // Keep the page on resize/orientation change.
  useEffect(() => {
    const onResize = () => {
      const el = ref.current;
      if (el) el.scrollLeft = indexOf(app.ui.page.peek()) * el.clientWidth;
    };
    addEventListener("resize", onResize);
    return () => removeEventListener("resize", onResize);
  }, []);

  const settle = () => {
    const el = ref.current;
    if (!el) return;
    const idx = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
    const p = PAGES[Math.min(PAGES.length - 1, Math.max(0, idx))]!;
    programmatic.current = false;
    app.ui.paging.value = false;
    if (p !== app.ui.page.peek()) {
      if (app.ui.page.peek() === "chat") closeAllOverlays(); // PAR-004: transient menus close with the page
      app.setPage(p);
    }
  };

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    el.style.setProperty("--pager-x", String(el.scrollLeft / Math.max(1, el.clientWidth)));
    if (!app.ui.paging.peek() && Math.abs(el.scrollLeft / Math.max(1, el.clientWidth) - PAGES.indexOf(app.ui.page.peek())) > 0.02) app.ui.paging.value = true;
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(settle, programmatic.current ? 60 : 110);
  };

  const touch = useRef<{ x: number; y: number; decided: boolean } | null>(null);
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    if (t) touch.current = { x: t.clientX, y: t.clientY, decided: false };
    dragging.current = true;
  };
  const onTouchMove = (e: TouchEvent) => {
    const t = e.touches[0];
    const s = touch.current;
    if (!t || !s || s.decided) return;
    const dx = Math.abs(t.clientX - s.x);
    const dy = Math.abs(t.clientY - s.y);
    if (dx < 8 && dy < 8) return;
    s.decided = true;
    // Horizontal paging starts: dismiss the keyboard with the system animation.
    if (dx > dy && document.activeElement instanceof HTMLElement && document.activeElement.matches("textarea, input")) {
      if (!(e.target as HTMLElement).closest(".hscroll, .code-block pre, .table-scroll, .math-display")) {
        document.activeElement.blur();
        app.bridge.send("keyboard.dismiss");
      }
    }
  };
  const onTouchEnd = () => {
    dragging.current = false;
    touch.current = null;
  };

  return (
    <div
      class="pager"
      ref={ref}
      onScroll={onScroll}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
    >
      {children.map((child, i) => (
        <section class={`page page-${PAGES[i]}`} aria-hidden={PAGES[i] !== page} key={PAGES[i]}>
          {child}
        </section>
      ))}
    </div>
  );
}
