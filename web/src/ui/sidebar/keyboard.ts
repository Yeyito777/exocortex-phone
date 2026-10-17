/**
 * WKWebView shows the keyboard for `focus()` only inside a user gesture. A
 * sheet's text field mounts a frame later, so the tap that opens it focuses a
 * hidden proxy input first; the field then takes focus and the keyboard stays.
 */
let proxy: HTMLInputElement | null = null;

export function primeKeyboard(): void {
  if (!proxy) {
    proxy = document.createElement("input");
    proxy.setAttribute("aria-hidden", "true");
    proxy.tabIndex = -1;
    proxy.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px;pointer-events:none;border:0;padding:0;";
    document.body.appendChild(proxy);
  }
  proxy.focus({ preventScroll: true });
}

/** Focus a freshly mounted field (keeps the primed keyboard up). */
export function focusField(el: HTMLInputElement | HTMLTextAreaElement | null, select = false): void {
  if (!el) return;
  el.focus({ preventScroll: true });
  if (select) el.select();
  else el.setSelectionRange(el.value.length, el.value.length);
}
