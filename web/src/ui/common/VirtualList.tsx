/**
 * Windowed list for rows of known height (the sidebar has thousands of chats).
 * Only rows within ~1.5 screens of the viewport are in the DOM. Offsets are
 * recomputed when the items or the `height` function change (pass a stable
 * function; a new one, e.g. for a new text size, re-lays the list out).
 */
import type { ComponentChildren, Ref } from "preact";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";

export interface VirtualListProps<T> {
  items: readonly T[];
  height(item: T): number;
  keyOf(item: T): string;
  render(item: T): ComponentChildren;
  overscanPx?: number;
  header?: ComponentChildren;
  footer?: ComponentChildren;
  class?: string;
  scrollRef?: Ref<HTMLDivElement>;
  onScroll?(el: HTMLDivElement): void;
  onTouchStart?(e: TouchEvent): void;
  onTouchMove?(e: TouchEvent): void;
  onTouchEnd?(e: TouchEvent): void;
}

export function VirtualList<T>(props: VirtualListProps<T>) {
  const inner = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: typeof innerHeight === "number" ? innerHeight : 800 });

  const offsets = useMemo(() => {
    const out = new Float64Array(props.items.length + 1);
    for (let i = 0; i < props.items.length; i++) out[i + 1] = out[i]! + props.height(props.items[i]!);
    return out;
  }, [props.items, props.height]);
  const total = offsets[props.items.length] ?? 0;

  const setRef = (el: HTMLDivElement | null) => {
    (inner as { current: HTMLDivElement | null }).current = el;
    const r = props.scrollRef;
    if (typeof r === "function") r(el);
    else if (r) (r as { current: HTMLDivElement | null }).current = el;
  };

  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const measure = () => {
      const height = el.clientHeight;
      const top = el.scrollTop;
      setView((v) => !height || (v.height === height && v.top === top) ? v : { height, top });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const overscan = props.overscanPx ?? 700;
  // When filtering/collapsing a long list WebKit clamps scrollTop after
  // layout. Cover the new end immediately, even before its scroll event.
  const top = Math.min(view.top, Math.max(0, total - view.height));
  const onScroll = () => {
    const el = inner.current;
    if (!el) return;
    props.onScroll?.(el);
    // Let native scrolling consume half the spare rows before reconciling.
    // Keep the other half for momentum, and follow a large jump immediately.
    const next = Math.max(0, el.scrollTop);
    if (Math.abs(next - view.top) > overscan / 2) setView({ top: next, height: view.height });
  };

  const lo = Math.max(0, top - overscan);
  const hi = top + view.height + overscan;
  // Binary search for the first row ending after `lo`.
  let a = 0, b = props.items.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (offsets[m + 1]! <= lo) a = m + 1;
    else b = m;
  }
  const rows: ComponentChildren[] = [];
  for (let i = a; i < props.items.length && offsets[i]! < hi; i++) {
    const item = props.items[i]!;
    rows.push(
      <div class="vrow" key={props.keyOf(item)} style={{ transform: `translateY(${offsets[i]}px)`, height: `${offsets[i + 1]! - offsets[i]!}px` }}>
        {props.render(item)}
      </div>,
    );
  }

  return (
    <div
      class={`vlist ${props.class ?? ""}`}
      ref={setRef}
      onScroll={onScroll}
      onTouchStart={props.onTouchStart}
      onTouchMove={props.onTouchMove}
      onTouchEnd={props.onTouchEnd}
      onTouchCancel={props.onTouchEnd}
    >
      {props.header}
      <div class="vlist-body" style={{ height: `${total}px` }}>{rows}</div>
      {props.footer}
    </div>
  );
}
