/** Inline stroke icons (24×24 grid, currentColor). Add new ones as small components here. */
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

export const IconChevronLeft = (p: P) => <Svg {...p}><path d="M15 5l-7 7 7 7" /></Svg>;
export const IconChevronRight = (p: P) => <Svg {...p}><path d="M9 5l7 7-7 7" /></Svg>;
export const IconChevronDown = (p: P) => <Svg {...p}><path d="M6 9l6 6 6-6" /></Svg>;
export const IconPlus = (p: P) => <Svg {...p}><path d="M12 5v14M5 12h14" /></Svg>;
export const IconSearch = (p: P) => <Svg {...p}><circle cx="11" cy="11" r="6.5" /><path d="M20 20l-4.2-4.2" /></Svg>;
export const IconClose = (p: P) => <Svg {...p}><path d="M6 6l12 12M18 6L6 18" /></Svg>;
export const IconGear = (p: P) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
  </Svg>
);
export const IconArrowUp = (p: P) => <Svg {...p} stroke-width="2.2"><path d="M12 19V5M5.5 11.5L12 5l6.5 6.5" /></Svg>;
export const IconArrowDown = (p: P) => <Svg {...p} stroke-width="2"><path d="M12 5v14M5.5 12.5L12 19l6.5-6.5" /></Svg>;
export const IconStop = (p: P) => <Svg {...p}><rect x="6.5" y="6.5" width="11" height="11" rx="1.5" fill="currentColor" stroke="none" /></Svg>;
export const IconQueue = (p: P) => <Svg {...p} stroke-width="2"><path d="M4 7h11M4 12h11M4 17h7M17 14v6M14 17h6" /></Svg>;
export const IconFolder = (p: P) => <Svg {...p}><path d="M3.5 6.5a1 1 0 0 1 1-1h4.6l2 2.2h8.4a1 1 0 0 1 1 1v9.8a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" /></Svg>;
export const IconFolderOpen = (p: P) => <Svg {...p}><path d="M3.5 17.5V6.5a1 1 0 0 1 1-1h4.6l2 2.2h7.4a1 1 0 0 1 1 1v1.3" /><path d="M3.5 17.5l2.6-6.4a1 1 0 0 1 .9-.6h13.6a.6.6 0 0 1 .6.8l-2.4 6.2a1 1 0 0 1-.9.6H4.5" /></Svg>;
export const IconFolderPlus = (p: P) => <Svg {...p}><path d="M3.5 6.5a1 1 0 0 1 1-1h4.6l2 2.2h8.4a1 1 0 0 1 1 1v9.8a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" /><path d="M12 11v5M9.5 13.5h5" /></Svg>;
export const IconPin = (p: P) => <Svg {...p}><path d="M9 4h6l-1 5 3 3v1.5H7V12l3-3z" /><path d="M12 13.5V20" /></Svg>;
export const IconStar = (p: P) => <Svg {...p}><path d="M12 4l2.4 5 5.4.6-4 3.7 1.1 5.3L12 15.9l-4.9 2.7 1.1-5.3-4-3.7 5.4-.6z" fill="currentColor" /></Svg>;
export const IconMuted = (p: P) => <Svg {...p}><path d="M6 15V10a6 6 0 0 1 9.5-4.9M18 10v5l1.5 2H8M10 20a2 2 0 0 0 4 0M4 4l16 16" /></Svg>;
export const IconCopy = (p: P) => <Svg {...p}><rect x="8.5" y="8.5" width="11" height="11" rx="1.5" /><path d="M15.5 8.5V5.5a1 1 0 0 0-1-1h-9a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3" /></Svg>;
export const IconMore = (p: P) => <Svg {...p} stroke-width="2.4"><path d="M6 12h.01M12 12h.01M18 12h.01" /></Svg>;
export const IconRefresh = (p: P) => <Svg {...p}><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5" /></Svg>;
export const IconTrash = (p: P) => <Svg {...p}><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13" /></Svg>;
export const IconCheck = (p: P) => <Svg {...p} stroke-width="2.2"><path d="M5 12.5l4.5 4.5L19 7.5" /></Svg>;
export const IconBolt = (p: P) => <Svg {...p}><path d="M13 3L5 13.5h6L10 21l8-10.5h-6z" fill="currentColor" stroke="none" /></Svg>;
export const IconClock = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" /></Svg>;
export const IconDownload = (p: P) => <Svg {...p}><path d="M12 4v11M7 10.5l5 5 5-5M5 20h14" /></Svg>;
