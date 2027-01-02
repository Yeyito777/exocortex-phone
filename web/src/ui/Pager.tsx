/**
 * Three horizontally paged screens (settings | sidebar | chat) using native
 * scroll-snap, so paging has iOS's own physics and direction locking. Pages
 * stay mounted: swiping never rebuilds the transcript or composer.
 *
 * Past the chat (the last page) the pager has a little more to scroll: the ↩
 * room of a chat message's swipe to reply (chat/swipe-reply.ts, root.css
 * .page-cell). The page itself stays put there, and it always comes back.
 */
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useApp } from "./context";
import { PAGES, type Page } from "../state/ui";
import { closeAllOverlays } from "./overlay/overlay";

/** A slide that hasn't moved for this long was dropped. */
const SLIDE_STALL_MS = 200;

/** How far the pager is scrolled past its last page, into the ↩ room. */
export function replyPull(pager: HTMLElement): number {
  return Math.max(0, pager.scrollLeft - (PAGES.length - 1) * pager.clientWidth);
}

function leaveReplyRoom(pager: HTMLElement): void {
  if (replyPull(pager) > 0) pager.scrollTo({ left: (PAGES.length - 1) * pager.clientWidth, behavior: "smooth" });
}

export function Pager({ children }: { children: [ComponentChildren, ComponentChildren, ComponentChildren] }) {
  const app = useApp();
  const ref = useRef<HTMLDivElement>(null);
  /** A programmatic (smooth) page change in flight: its start time. */
  const programmatic = useRef<number | null>(null);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragging = useRef(false);
  const deferredPage = useRef(false);
  const page = app.ui.page.value;
  const request = app.ui.pageRequest.value;
  /** Where the slide was at the last check, and since when it hasn't moved. */
  const stall = useRef({ left: -1, since: 0 });

  // Keep all snap targets in the initial layout, but paint the restored page
  // before mounting the offscreen transcript or sidebar. Mount the others
  // after paint (or on an immediate swipe), then keep them mounted for good.
  const [initialPage, setInitialPage] = useState<Page | null>(page);
  useEffect(() => { setInitialPage(null); }, []);

  const indexOf = (p: Page) => PAGES.indexOf(p);

  // Initial position before first paint (no visible jump on boot/reload).
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.scrollLeft = indexOf(app.ui.page.peek()) * el.clientWidth;
  }, []);

  const scrollToPage = (destination: Page) => {
    const el = ref.current;
    if (!el) return;
    const target = indexOf(destination) * el.clientWidth;
    const jump = app.ui.jump;
    app.ui.jump = false;
    if (Math.abs(el.scrollLeft - target) < 2) {
      // A second tap can reverse a smooth scroll before its first frame.
      // The old animation would otherwise finish on the wrong page.
      if (programmatic.current !== null) {
        el.scrollTo({ left: target, behavior: "auto" });
        programmatic.current = null;
        app.ui.paging.value = false;
      }
      return;
    }
    programmatic.current = performance.now();
    stall.current = { left: el.scrollLeft, since: programmatic.current };
    // WebKit keeps a focused field in view and cancels the scroll: a field on the page being
    // left gives up focus (and the keyboard), like it does when swiping away.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.matches("textarea, input") && !focused.closest(`.page-${destination}`)) {
      focused.blur();
      app.bridge.send("keyboard.dismiss");
    }
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ left: target, behavior: reduce || jump ? "auto" : "smooth" });
    // WebKit can drop the slide without a single scroll event: check on it anyway.
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(settle, 60);
  };

  // Claim programmatic navigation during layout. A scroll timer from the
  // previous page can fire before a passive effect, undoing the tap.
  useLayoutEffect(() => {
    deferredPage.current = dragging.current;
    if (!dragging.current) scrollToPage(page);
  }, [page, request]);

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
    // A pause during a drag is not a page change. Release restarts
    // settling even if the finger stops exactly on the next snap point.
    if (!el || dragging.current) return;
    // A smooth scroll can pause between events (or report its start before moving): never
    // let that snap the page back to where it came from while it is still on its way.
    // Only a finger ends it early (onTouchStart). One that stands still was dropped by
    // WebKit (the new chat's layout snaps the pager back): go there at once.
    const target = indexOf(app.ui.page.peek()) * el.clientWidth;
    if (programmatic.current !== null && Math.abs(el.scrollLeft - target) > 2) {
      const now = performance.now();
      if (Math.abs(el.scrollLeft - stall.current.left) > 1) stall.current = { left: el.scrollLeft, since: now };
      if (now - stall.current.since < SLIDE_STALL_MS && now - programmatic.current < 1000) {
        settleTimer.current = setTimeout(settle, 60);
        return;
      }
      el.scrollTo({ left: target, behavior: "auto" });
    }
    leaveReplyRoom(el);
    const idx = Math.round(el.scrollLeft / Math.max(1, el.clientWidth));
    const p = PAGES[Math.min(PAGES.length - 1, Math.max(0, idx))]!;
    programmatic.current = null;
    app.ui.paging.value = false;
    if (p !== app.ui.page.peek()) {
      if (app.ui.page.peek() === "chat") closeAllOverlays(); // PAR-004: transient menus close with the page
      app.setPage(p);
    }
  };

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    const at = Math.min(PAGES.length - 1, el.scrollLeft / Math.max(1, el.clientWidth));
    el.style.setProperty("--pager-x", String(at));
    if (!app.ui.paging.peek() && Math.abs(at - PAGES.indexOf(app.ui.page.peek())) > 0.02) app.ui.paging.value = true;
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(settle, programmatic.current !== null ? 60 : 110);
  };

  const touch = useRef<{ x: number; y: number; decided: boolean; revision: number } | null>(null);
  const onTouchStart = (e: TouchEvent) => {
    if (initialPage) setInitialPage(null);
    const t = e.touches[0];
    if (t) touch.current = { x: t.clientX, y: t.clientY, decided: false, revision: app.ui.navigationRevision };
    dragging.current = true;
    programmatic.current = null; // the finger takes over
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
      // A drag to the left on a chat message replies to it (swipe-reply.ts); one to the right pages back.
      const replies = t.clientX < s.x && (e.target as HTMLElement).closest(".swipe-pulling");
      if (!replies && !(e.target as HTMLElement).closest(".hscroll, .code-block pre, .table-scroll, .math-display")) {
        document.activeElement.blur();
        app.bridge.send("keyboard.dismiss");
      }
    }
  };
  // The global tracker also sees releases on unmounted chat rows.
  useLayoutEffect(() => app.ui.touching.subscribe(touching => {
    if (touching || !dragging.current) return;
    dragging.current = false;
    // A link from one Chat to another leaves page unchanged, so the
    // page effect alone cannot distinguish it from the old back swipe.
    const navigation = touch.current?.revision;
    touch.current = null;
    if (deferredPage.current || (navigation !== undefined && navigation !== app.ui.navigationRevision)) {
      // A deep link or notification selected a page during this touch.
      // There may be no native scroll event at all after release.
      deferredPage.current = false;
      scrollToPage(app.ui.page.peek());
    } else if (ref.current) {
      // iOS leaves a fast swipe at the end of the room instead of snapping it back.
      leaveReplyRoom(ref.current);
    }
    if (app.ui.paging.peek()) {
      if (settleTimer.current) clearTimeout(settleTimer.current);
      settleTimer.current = setTimeout(settle, 110);
    }
  }), [app]);

  return (
    <div
      class="pager"
      ref={ref}
      onScroll={onScroll}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
    >
      {children.map((child, i) => {
        const section = (
          <section class={`page page-${PAGES[i]}`} aria-hidden={PAGES[i] !== page} key={PAGES[i]}>
            {!initialPage || PAGES[i] === initialPage || PAGES[i] === page ? child : null}
          </section>
        );
        return PAGES[i] === "chat" ? <div class="page-cell" key="chat"><div class="page-snap" />{section}</div> : section;
      })}
    </div>
  );
}
