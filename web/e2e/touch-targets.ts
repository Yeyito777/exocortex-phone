/**
 * Touch-target audit: for every visible control on screen, the size of the
 * region that actually activates it, measured with `elementFromPoint` (so
 * `::before` hit extensions count, and neighbours or overlays that steal the
 * edges do not). Reports controls whose region is under 44×44 pt.
 */
import type { Page } from "playwright-core";

export interface SmallTarget { label: string; w: number; h: number }

export async function smallTargets(page: Page, min = 44): Promise<SmallTarget[]> {
  return page.evaluate((min) => {
    const SEL = "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=option], [role=tab], [role=switch]";
    const vw = innerWidth, vh = innerHeight;
    const out: { label: string; w: number; h: number }[] = [];
    const owns = (el: Element, hit: Element | null) => !!hit && (el.contains(hit) || (hit.tagName === "LABEL" && hit.contains(el)) || (el.closest("label")?.contains(hit) ?? false));
    const scan = (el: Element, x: number, y: number, dx: number, dy: number) => {
      let n = 0;
      for (; n < min; n++) {
        const px = x + dx * (n + 1), py = y + dy * (n + 1);
        if (px < 0 || py < 0 || px >= vw || py >= vh) return min; // the screen edge is part of the target
        if (!owns(el, document.elementFromPoint(px, py))) break;
      }
      return n;
    };
    for (const el of document.querySelectorAll(SEL)) {
      if ((el as HTMLButtonElement).disabled) continue;
      // Nested controls (an icon inside a button) are measured as their outer control.
      const outer = el.parentElement?.closest(SEL);
      if (outer && outer !== el) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1 || r.left < 0 || r.top < 0 || r.right > vw || r.bottom > vh) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.pointerEvents === "none" || Number(cs.opacity) === 0) continue;
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (!owns(el, document.elementFromPoint(cx, cy))) continue; // covered (behind a sheet, scrolled under a bar)
      // Inside a scroll area, only targets fully in its visible part are measured.
      const scroller = (el as HTMLElement).closest(".vlist, .transcript, .sheet-body, .ops-scroll, .settings-scroll, .picker-list, .reader-scroll, .find-results");
      if (scroller && scroller !== el) {
        const s = scroller.getBoundingClientRect();
        if (r.top < s.top || r.bottom > s.bottom) continue;
      }
      const w = Math.min(min, scan(el, cx, cy, -1, 0) + scan(el, cx, cy, 1, 0) + 1);
      const h = Math.min(min, scan(el, cx, cy, 0, -1) + scan(el, cx, cy, 0, 1) + 1);
      if (w < min - 0.5 || h < min - 0.5) {
        const name = el.getAttribute("aria-label") || (el as HTMLElement).innerText?.trim().split("\n")[0]?.slice(0, 40) || (el as HTMLInputElement).placeholder || "";
        out.push({ label: `${el.tagName.toLowerCase()}.${[...el.classList].join(".")} "${name}"`, w: Math.round(w), h: Math.round(h) });
      }
    }
    return out;
  }, min);
}
