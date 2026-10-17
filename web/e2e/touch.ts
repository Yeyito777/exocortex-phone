/**
 * Synthesised touch gestures for WebKit (Playwright has only `touchscreen.tap`):
 * long press, hold-and-drag, all dispatched on the touched element like iOS
 * (the touch stream stays on its original target). WebKit on desktop has no
 * Touch constructor, so events are plain Events carrying touch lists.
 */
import type { Page } from "playwright-core";

export interface Point { x: number; y: number }

/** Touch down at the centre of `selector` (or `at`), returning the point. */
export async function touchDown(page: Page, selector: string, at?: Point, nth = 0): Promise<Point> {
  return page.evaluate(({ selector, at, nth }) => {
    const el = document.querySelectorAll<HTMLElement>(selector)[nth];
    if (!el) throw new Error(`no ${selector}`);
    const r = el.getBoundingClientRect();
    const x = at?.x ?? r.left + r.width / 2;
    const y = at?.y ?? r.top + r.height / 2;
    // Like iOS, the touch goes to what is under the finger — but tests aim at `el`.
    const hit = document.elementFromPoint(x, y) as HTMLElement | null;
    const target = hit && el.contains(hit) ? hit : el;
    (window as any).__touchTarget = target;
    (window as any).__fireTouch = (type: string, tgt: HTMLElement, px: number, py: number) => {
      const t = { identifier: 1, target: tgt, clientX: px, clientY: py, pageX: px, pageY: py, screenX: px, screenY: py };
      const ev = new Event(type, { bubbles: true, cancelable: true });
      const live = type === "touchend" || type === "touchcancel" ? [] : [t];
      Object.defineProperty(ev, "touches", { value: live });
      Object.defineProperty(ev, "targetTouches", { value: live });
      Object.defineProperty(ev, "changedTouches", { value: [t] });
      tgt.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    (window as any).__touchFrom = { x, y, moved: 0 };
    (window as any).__fireTouch("touchstart", target, x, y);
    return { x, y };
  }, { selector, at, nth });
}

export async function touchMove(page: Page, to: Point, steps = 8, from?: Point): Promise<void> {
  for (let i = 1; i <= steps; i++) {
    await page.evaluate(({ to, from, i, steps }) => {
      const target = (window as any).__touchTarget as HTMLElement;
      const f = from ?? to;
      const x = f.x + ((to.x - f.x) * i) / steps;
      const y = f.y + ((to.y - f.y) * i) / steps;
      const st = (window as any).__touchFrom;
      st.moved = Math.max(st.moved, Math.hypot(x - st.x, y - st.y));
      (window as any).__fireTouch("touchmove", target, x, y);
    }, { to, from, i, steps });
    await page.waitForTimeout(16);
  }
}

export async function touchUp(page: Page, at: Point): Promise<void> {
  await page.evaluate(({ at }) => {
    const target = (window as any).__touchTarget as HTMLElement;
    const prevented = (window as any).__fireTouch("touchend", target, at.x, at.y);
    // iOS synthesises a click only after an unprevented touch that stayed put.
    if (!prevented && ((window as any).__touchFrom?.moved ?? 0) < 10) target.click();
  }, { at });
}

/** Hold still for `ms` (the long-press recognises at 600 ms), then lift. */
export async function longPress(page: Page, selector: string, ms = 750, nth = 0): Promise<Point> {
  const p = await touchDown(page, selector, undefined, nth);
  await page.waitForTimeout(ms);
  await touchUp(page, p);
  return p;
}
