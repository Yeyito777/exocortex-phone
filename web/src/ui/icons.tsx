/**
 * The app's one icon set: inline stroke icons on a 24×24 grid in currentColor.
 * Every feature imports from here; add new ones as small components below.
 * Defaults (stroke width, fills) come before the caller's props, so
 * `<IconArrowUp stroke-width="1.8" />` overrides them.
 */
import type { JSX, SVGAttributes } from "preact";

type P = SVGAttributes<SVGSVGElement>;

function Svg(props: P & { children: JSX.Element | JSX.Element[] }) {
  const { children, ...rest } = props;
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" {...rest}>
      {children}
    </svg>
  );
}

const FOLDER = "M3.5 6.5a1 1 0 0 1 1-1h4.6l2 2.2h8.4a1 1 0 0 1 1 1v9.8a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z";
const STAR = "M12 4l2.4 5 5.4.6-4 3.7 1.1 5.3L12 15.9l-4.9 2.7 1.1-5.3-4-3.7 5.4-.6z";
const PIN = "M9 4h6l-1 5 3 3v1.5H7V12l3-3z";

// ── navigation & arrows ──────────────────────────────────────────
export const IconChevronLeft = (p: P) => <Svg {...p}><path d="M15 5l-7 7 7 7" /></Svg>;
export const IconChevronRight = (p: P) => <Svg {...p}><path d="M9 5l7 7-7 7" /></Svg>;
export const IconChevronDown = (p: P) => <Svg {...p}><path d="M6 9l6 6 6-6" /></Svg>;
export const IconChevronUp = (p: P) => <Svg {...p}><path d="M6 15l6-6 6 6" /></Svg>;
export const IconArrowUp = (p: P) => <Svg stroke-width="2.2" {...p}><path d="M12 19V5M5.5 11.5L12 5l6.5 6.5" /></Svg>;
export const IconArrowDown = (p: P) => <Svg stroke-width="2" {...p}><path d="M12 5v14M5.5 12.5L12 19l6.5-6.5" /></Svg>;
export const IconJump = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5v8M8.5 12.5L12 16l3.5-3.5" /></Svg>;
export const IconOpen = (p: P) => <Svg {...p}><path d="M14 4.5h5.5V10M19.5 4.5L11 13M17 14v5a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1V8.5a1 1 0 0 1 1-1H10" /></Svg>;
export const IconUndo = (p: P) => <Svg {...p}><path d="M9 7.5L4.5 12 9 16.5" /><path d="M4.5 12h10a5 5 0 0 1 0 10H12" /></Svg>;
export const IconRedo = (p: P) => <Svg {...p}><path d="M15 7.5l4.5 4.5-4.5 4.5" /><path d="M19.5 12h-10a5 5 0 0 0 0 10H12" /></Svg>;
/** Reply to a message (the reply bar, the swipe's mark). */
export const IconReply = (p: P) => <Svg {...p}><path d="M10 7L5 12l5 5" /><path d="M5 12h9a5 5 0 0 1 5 5v1" /></Svg>;
export const IconRewind = (p: P) => <Svg {...p}><path d="M9 14L4.5 9.5 9 5" /><path d="M4.5 9.5H15a4.5 4.5 0 0 1 0 9h-3" /></Svg>;

// ── actions ──────────────────────────────────────────────────────
export const IconPlus = (p: P) => <Svg {...p}><path d="M12 5v14M5 12h14" /></Svg>;
export const IconClose = (p: P) => <Svg {...p}><path d="M6 6l12 12M18 6L6 18" /></Svg>;
export const IconCheck = (p: P) => <Svg stroke-width="2.2" {...p}><path d="M5 12.5l4.5 4.5L19 7.5" /></Svg>;
export const IconSearch = (p: P) => <Svg {...p}><circle cx="11" cy="11" r="6.5" /><path d="M20 20l-4.2-4.2" /></Svg>;
export const IconMore = (p: P) => <Svg stroke-width="2.4" {...p}><path d="M6 12h.01M12 12h.01M18 12h.01" /></Svg>;
export const IconRefresh = (p: P) => <Svg {...p}><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5" /></Svg>;
export const IconTrash = (p: P) => <Svg {...p}><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13" /></Svg>;
export const IconCopy = (p: P) => <Svg {...p}><rect x="8.5" y="8.5" width="11" height="11" rx="1.5" /><path d="M15.5 8.5V5.5a1 1 0 0 0-1-1h-9a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3" /></Svg>;
export const IconClone = (p: P) => <Svg {...p}><rect x="8.5" y="8.5" width="11" height="11" rx="1.5" /><path d="M15.5 8.5V5.5a1 1 0 0 0-1-1h-9a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3M14 11.5v5M11.5 14h5" /></Svg>;
export const IconPaste = (p: P) => <Svg {...p}><rect x="5.5" y="5" width="13" height="15.5" rx="1.5" /><path d="M9 5V3.5h6V5M9 11h6M9 14.5h4" /></Svg>;
export const IconPencil = (p: P) => <Svg {...p}><path d="M4.5 19.5l1-4.2L15.8 5a1.8 1.8 0 0 1 2.6 0l.6.6a1.8 1.8 0 0 1 0 2.6L8.7 18.5z" /><path d="M13.8 7l3.2 3.2" /></Svg>;
export const IconShare = (p: P) => <Svg {...p}><path d="M12 4v11M8 8l4-4 4 4" /><path d="M6 11.5H5a1 1 0 0 0-1 1V19a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6.5a1 1 0 0 0-1-1h-1" /></Svg>;
/** Download / save to Photos. */
export const IconDownload = (p: P) => <Svg {...p}><path d="M12 4v11M7 10.5l5 5 5-5M5 20h14" /></Svg>;
export const IconExport = (p: P) => <Svg {...p}><path d="M6 3.5h8l4 4v12.5a.5.5 0 0 1-.5.5h-11a.5.5 0 0 1-.5-.5z" /><path d="M12 10v7M9 14l3 3 3-3" /></Svg>;
export const IconStop = (p: P) => <Svg {...p}><rect x="6.5" y="6.5" width="11" height="11" rx="1.5" fill="currentColor" stroke="none" /></Svg>;
export const IconQueue = (p: P) => <Svg stroke-width="2" {...p}><path d="M4 7h11M4 12h11M4 17h7M17 14v6M14 17h6" /></Svg>;
export const IconBackground = (p: P) => <Svg {...p}><rect x="4" y="4" width="11" height="11" rx="1.5" /><path d="M9 20h10a1 1 0 0 0 1-1V9" /></Svg>;
export const IconChecklist = (p: P) => <Svg {...p}><path d="M4 7l1.5 1.5L8 6M4 13l1.5 1.5L8 12M4 19l1.5 1.5L8 18M11 7.5h9M11 13.5h9M11 19.5h9" /></Svg>;
export const IconNote = (p: P) => <Svg {...p}><path d="M5 4.5h14v10.5l-4.5 4.5H5z" /><path d="M19 15h-4.5v4.5M8.5 8.5h7M8.5 12h4.5" /></Svg>;
export const IconSparkle = (p: P) => <Svg {...p}><path d="M12 3.5l1.8 5.2 5.2 1.8-5.2 1.8L12 17.5l-1.8-5.2-5.2-1.8 5.2-1.8z" /><path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" /></Svg>;

// ── documents & folders ──────────────────────────────────────────
export const IconDoc = (p: P) => <Svg {...p}><path d="M6.5 3.5h7l4 4v13h-11z" /><path d="M13.5 3.5v4h4M9 12h6M9 15.5h6" /></Svg>;
export const IconFile = (p: P) => <Svg {...p}><path d="M6.5 3.5h7l4 4V20a.5.5 0 0 1-.5.5H6.5A.5.5 0 0 1 6 20V4a.5.5 0 0 1 .5-.5z" /><path d="M13.5 3.5V8h4" /></Svg>;
export const IconFolder = (p: P) => <Svg {...p}><path d={FOLDER} /></Svg>;
/** Sidebar folder glyph (filled). */
export const IconFolderFill = (p: P) => <Svg {...p}><path d={FOLDER} fill="currentColor" stroke="none" /></Svg>;
export const IconFolderOpen = (p: P) => <Svg {...p}><path d="M3.5 17.5V6.5a1 1 0 0 1 1-1h4.6l2 2.2h7.4a1 1 0 0 1 1 1v1.3" /><path d="M3.5 17.5l2.6-6.4a1 1 0 0 1 .9-.6h13.6a.6.6 0 0 1 .6.8l-2.4 6.2a1 1 0 0 1-.9.6H4.5" /></Svg>;
export const IconFolderPlus = (p: P) => <Svg {...p}><path d={FOLDER} /><path d="M12 10.8v5.4M9.3 13.5h5.4" /></Svg>;
export const IconFolderMove = (p: P) => <Svg {...p}><path d={FOLDER} /><path d="M9 13.5h6M12.5 11l2.5 2.5-2.5 2.5" /></Svg>;
export const IconTray = (p: P) => <Svg {...p}><path d="M4 13.5l2.5-8h11l2.5 8v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" /><path d="M4 13.5h4.5l1 2h5l1-2H20" /></Svg>;

// ── sidebar marks & states ───────────────────────────────────────
export const IconChat = (p: P) => <Svg {...p}><path d="M5 5.5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-4.5 3.5v-3.5H5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z" fill="currentColor" stroke="none" /></Svg>;
export const IconPin = (p: P) => <Svg {...p}><path d={PIN} /><path d="M12 13.5V20" /></Svg>;
export const IconPinOff = (p: P) => <Svg {...p}><path d={PIN} /><path d="M12 13.5V20M4 4l16 16" /></Svg>;
export const IconStar = (p: P) => <Svg {...p}><path d={STAR} fill="currentColor" /></Svg>;
export const IconStarLine = (p: P) => <Svg {...p}><path d={STAR} /></Svg>;
export const IconStarOff = (p: P) => <Svg {...p}><path d={STAR} /><path d="M4 4l16 16" /></Svg>;
export const IconBell = (p: P) => <Svg {...p}><path d="M6 15V10a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0" /></Svg>;
export const IconBellOff = (p: P) => <Svg {...p}><path d="M6 15V10a6 6 0 0 1 9.5-4.9M18 10v5l1.5 2H8M10 20a2 2 0 0 0 4 0M4 4l16 16" /></Svg>;
export const IconHash = (p: P) => <Svg {...p}><path d="M9.5 4l-2 16M16.5 4l-2 16M5 9h15M4 15h15" /></Svg>;
export const IconCheckCircle = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" fill="currentColor" stroke="none" /><path d="M8 12.3l2.7 2.7L16.2 9.5" stroke="var(--app-background)" stroke-width="2" /></Svg>;
export const IconCircle = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" /></Svg>;
export const IconGearSmall = (p: P) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="3" />
    <path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4L18 18M6 18l1.6-1.6M16.4 7.6L18 6" />
  </Svg>
);

// ── status & info ────────────────────────────────────────────────
export const IconInfo = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5.5M12 7.6v.1" /></Svg>;
export const IconWarning = (p: P) => <Svg {...p}><path d="M12 4l9 15.5H3z" fill="currentColor" stroke="none" /><path d="M12 10v4.5M12 17v.01" stroke="var(--app-background)" stroke-width="2" /></Svg>;
export const IconBolt = (p: P) => <Svg {...p}><path d="M13 3L5 13.5h6L10 21l8-10.5h-6z" fill="currentColor" stroke="none" /></Svg>;
export const IconClock = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" /></Svg>;

// ── media ────────────────────────────────────────────────────────
export const IconMic = (p: P) => <Svg {...p}><rect x="9" y="3.5" width="6" height="11" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5" /></Svg>;
export const IconLock = (p: P) => <Svg {...p}><rect x="5.5" y="10.5" width="13" height="9.5" rx="2" /><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3" /></Svg>;
export const IconPause = (p: P) => <Svg {...p}><rect x="7" y="5.5" width="3.2" height="13" rx="0.8" fill="currentColor" stroke="none" /><rect x="13.8" y="5.5" width="3.2" height="13" rx="0.8" fill="currentColor" stroke="none" /></Svg>;
export const IconPlay = (p: P) => <Svg {...p}><path d="M8 5.5v13l10.5-6.5z" fill="currentColor" stroke="none" /></Svg>;
export const IconPhoto = (p: P) => <Svg {...p}><rect x="3.5" y="5" width="17" height="14" rx="1.5" /><circle cx="9" cy="10" r="1.7" /><path d="M20.5 15.5l-4.5-4.5-7.5 8" /></Svg>;
export const IconCamera = (p: P) => <Svg {...p}><path d="M4 8.5a1 1 0 0 1 1-1h2.6l1.6-2.2h5.6l1.6 2.2H19a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" /><circle cx="12" cy="13" r="3.4" /></Svg>;

// ── ops panels ───────────────────────────────────────────────────
export const IconGoal = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="4" /><circle cx="12" cy="12" r="0.8" fill="currentColor" /></Svg>;
export const IconChrono = (p: P) => <Svg {...p}><circle cx="12" cy="13" r="7.5" /><path d="M12 9v4l2.5 1.5M9.5 3h5" /></Svg>;
export const IconAside = (p: P) => <Svg {...p}><path d="M4.5 5.5h15v10h-8l-4 3.5v-3.5h-3z" /><path d="M8.5 10.5h7" /></Svg>;
export const IconGauge = (p: P) => <Svg {...p}><path d="M4 17a8 8 0 1 1 16 0" /><path d="M12 17l4-5" /></Svg>;
