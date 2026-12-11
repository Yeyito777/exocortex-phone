/**
 * The chat riding the keyboard (shell `keyboard` events) as a compositor
 * transform, not a layout animation. The old way transitioned the chat page's
 * padding-bottom: every frame re-laid out the page, resized the transcript's
 * scroller and ran its resize correction (owner Dec 11: ~20 fps, jittery).
 *
 * Now the layout changes once, at the end of the lift where the extra room is
 * hidden by the moving content: opening, the composer (and the transcript
 * when it is at its newest message, which it then stays pinned to) slide up
 * by transform over the old layout and the layout catches up when they land;
 * closing, the layout is let down at once and the content, held up by the same
 * transform, slides down. The moving rows only pass under the opaque header.
 * `--kb-chat` is the chat's laid-out keyboard height; `--kb` (sheets) moves at
 * once, as before.
 */
/** Slid by transform: the composer always; the transcript too when it follows the newest message (it stays pinned to its bottom). */
const COMPOSER = ".chat-page > .composer-wrap";
const BODY = ".chat-page > .chat-body";

let committed = 0;
let animations: Animation[] = [];
let target = 0;

/** How far up the composer's content sits for keyboard height `kb`: the keyboard, or the home bar's inset under no keyboard. */
function rise(kb: number, sab: number): number {
  return Math.max(kb, sab);
}

function safeBottom(root: HTMLElement): number {
  return parseFloat(getComputedStyle(root).getPropertyValue("--sab")) || 0;
}

/** The transform the moving elements show right now (mid-lift), in px. */
function currentOffset(): number {
  const el = animations[0]?.effect instanceof KeyframeEffect ? (animations[0].effect.target as HTMLElement | null) : null;
  if (!el) return 0;
  const m = new DOMMatrixReadOnly(getComputedStyle(el).transform === "none" ? undefined : getComputedStyle(el).transform);
  return m.m42;
}

function commit(root: HTMLElement, kb: number): void {
  committed = kb;
  root.style.setProperty("--kb-chat", `${kb}px`);
}

export function liftChat(root: HTMLElement, kb: number, durationSec: number, curve: string): void {
  target = kb;
  const sab = safeBottom(root);
  const offset = currentOffset();
  for (const a of animations) a.cancel();
  animations = [];
  // Scrolled up, the transcript keeps its place (as it always did) and only the composer moves over it.
  const sc = document.querySelector<HTMLElement>(".chat-page .transcript");
  const atBottom = !!sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 4;
  const els = [...document.querySelectorAll<HTMLElement>(atBottom ? `${COMPOSER}, ${BODY}` : COMPOSER)];
  const ms = Math.max(0, durationSec) * 1000;
  const from0 = -rise(committed, sab) + offset; // where the content is now, from the no-keyboard layout
  // Opening: keep the old (taller) layout and slide up; closing: let the layout down now and slide down.
  const layout = kb > committed ? committed : kb;
  if (layout !== committed) commit(root, layout);
  const from = from0 + rise(layout, sab);
  const to = -rise(kb, sab) + rise(layout, sab);
  if (!els.length || ms < 16 || (from === 0 && to === 0)) { commit(root, kb); return; }
  const frames = [{ transform: `translate3d(0, ${from}px, 0)` }, { transform: `translate3d(0, ${to}px, 0)` }];
  const done = () => {
    if (target !== kb || !animations.length) return;
    // The layout catches up in the same frame the transform goes: nothing moves.
    commit(root, kb);
    for (const a of animations) a.cancel();
    animations = [];
  };
  animations = els.map((el) => el.animate(frames, { duration: ms, easing: curve || "ease-out", fill: "forwards" }));
  animations[0]!.onfinish = done;
}
