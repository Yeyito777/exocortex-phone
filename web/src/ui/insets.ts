/**
 * The safe areas, known before iOS tells them. A page that a push launched in
 * the background gets no insets until the app is on screen, and would open
 * under the clock and then jump. So the last ones stand in: the app is
 * portrait only, and they never change on one phone.
 */
import type { Persist } from "../state/persist";

const KEY = "ui/insets";

export async function installInsets(persist: Persist): Promise<void> {
  const root = document.documentElement;
  let known = "";
  const use = (top: number, bottom: number): void => {
    known = `${top},${bottom}`;
    root.style.setProperty("--sat", `${top}px`);
    root.style.setProperty("--sab", `${bottom}px`);
  };
  const saved = await persist.getJSON<{ top: number; bottom: number }>(KEY).catch(() => null);
  if (saved && saved.top > 0) use(saved.top, saved.bottom);
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;width:env(safe-area-inset-bottom,0px);height:env(safe-area-inset-top,0px)";
  document.body.append(probe);
  new ResizeObserver(() => {
    const top = probe.offsetHeight;
    const bottom = probe.offsetWidth;
    if (!top || `${top},${bottom}` === known) return;
    use(top, bottom);
    void persist.setJSON(KEY, { top, bottom });
  }).observe(probe);
}
