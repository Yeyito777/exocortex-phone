import type { ComponentChildren } from "preact";
import "./topbar.css";

/**
 * Shared top bar for every page: safe-area padding, 44pt row, hairline and
 * the page rail (three segments, the current page lit in the accent colour;
 * none over a chat).
 */
export function TopBar(props: { left?: ComponentChildren; center?: ComponentChildren; right?: ComponentChildren; page?: 0 | 1 | 2 }) {
  return (
    <header class="topbar">
      <div class="topbar-row">
        <div class="topbar-side left">{props.left}</div>
        <div class="topbar-center">{props.center}</div>
        <div class="topbar-side right">{props.right}</div>
      </div>
      {props.page !== undefined && <div class="topbar-rail" aria-hidden="true">
        {[0, 1, 2].map((i) => <span class={i === props.page ? "on" : ""} />)}
      </div>}
    </header>
  );
}
