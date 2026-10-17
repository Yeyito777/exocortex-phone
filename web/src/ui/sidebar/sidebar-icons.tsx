/** Sidebar-only stroke icons (24×24 grid, currentColor), same style as ../icons.tsx. */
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

export const IconChat = (p: P) => <Svg {...p}><path d="M5 5.5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-4.5 3.5v-3.5H5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z" fill="currentColor" stroke="none" /></Svg>;
export const IconFolder = (p: P) => <Svg {...p}><path d="M3.5 6.5a1 1 0 0 1 1-1h4.6l2 2.2h8.4a1 1 0 0 1 1 1v9.8a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" fill="currentColor" stroke="none" /></Svg>;
export const IconPinOff = (p: P) => <Svg {...p}><path d="M9 4h6l-1 5 3 3v1.5H7V12l3-3z" /><path d="M12 13.5V20M4 4l16 16" /></Svg>;
export const IconStarLine = (p: P) => <Svg {...p}><path d="M12 4l2.4 5 5.4.6-4 3.7 1.1 5.3L12 15.9l-4.9 2.7 1.1-5.3-4-3.7 5.4-.6z" /></Svg>;
export const IconStarOff = (p: P) => <Svg {...p}><path d="M12 4l2.4 5 5.4.6-4 3.7 1.1 5.3L12 15.9l-4.9 2.7 1.1-5.3-4-3.7 5.4-.6z" /><path d="M4 4l16 16" /></Svg>;
export const IconBell = (p: P) => <Svg {...p}><path d="M6 15V10a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0" /></Svg>;
export const IconBellOff = (p: P) => <Svg {...p}><path d="M6 15V10a6 6 0 0 1 9.5-4.9M18 10v5l1.5 2H8M10 20a2 2 0 0 0 4 0M4 4l16 16" /></Svg>;
export const IconPencil = (p: P) => <Svg {...p}><path d="M4.5 19.5l1-4.2L15.8 5a1.8 1.8 0 0 1 2.6 0l.6.6a1.8 1.8 0 0 1 0 2.6L8.7 18.5z" /><path d="M13.8 7l3.2 3.2" /></Svg>;
export const IconFolderMove = (p: P) => <Svg {...p}><path d="M3.5 6.5a1 1 0 0 1 1-1h4.6l2 2.2h8.4a1 1 0 0 1 1 1v9.8a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" /><path d="M9 13.5h6M12.5 11l2.5 2.5-2.5 2.5" /></Svg>;
export const IconClone = (p: P) => <Svg {...p}><rect x="8.5" y="8.5" width="11" height="11" rx="1.5" /><path d="M15.5 8.5V5.5a1 1 0 0 0-1-1h-9a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3M14 11.5v5M11.5 14h5" /></Svg>;
export const IconHash = (p: P) => <Svg {...p}><path d="M9.5 4l-2 16M16.5 4l-2 16M5 9h15M4 15h15" /></Svg>;
export const IconSparkle = (p: P) => <Svg {...p}><path d="M12 3.5l1.8 5.2 5.2 1.8-5.2 1.8L12 17.5l-1.8-5.2-5.2-1.8 5.2-1.8z" /><path d="M18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z" /></Svg>;
export const IconCheckCircle = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" fill="currentColor" stroke="none" /><path d="M8 12.3l2.7 2.7L16.2 9.5" stroke="var(--app-background)" stroke-width="2" /></Svg>;
export const IconCircle = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" /></Svg>;
export const IconUndo = (p: P) => <Svg {...p}><path d="M9 7.5L4.5 12 9 16.5" /><path d="M4.5 12h10a5 5 0 0 1 0 10H12" /></Svg>;
export const IconRedo = (p: P) => <Svg {...p}><path d="M15 7.5l4.5 4.5-4.5 4.5" /><path d="M19.5 12h-10a5 5 0 0 0 0 10H12" /></Svg>;
export const IconDoc = (p: P) => <Svg {...p}><path d="M6.5 3.5h7.5l4 4v12a1 1 0 0 1-1 1H6.5a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1z" /><path d="M13.5 3.5V8h4.5M8.5 12.5h7M8.5 16h7" /></Svg>;
export const IconChecklist = (p: P) => <Svg {...p}><path d="M4 7l1.5 1.5L8 6M4 13l1.5 1.5L8 12M4 19l1.5 1.5L8 18M11 7.5h9M11 13.5h9M11 19.5h9" /></Svg>;
export const IconJump = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5v8M8.5 12.5L12 16l3.5-3.5" /></Svg>;
export const IconEllipsis = (p: P) => <Svg {...p} stroke-width="2.4"><path d="M6 12h.01M12 12h.01M18 12h.01" /></Svg>;
export const IconFolderPlus = (p: P) => <Svg {...p}><path d="M3.5 6.5a1 1 0 0 1 1-1h4.6l2 2.2h8.4a1 1 0 0 1 1 1v9.8a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" /><path d="M12 10.8v5.4M9.3 13.5h5.4" /></Svg>;
export const IconGearSmall = (p: P) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="3" />
    <path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4L18 18M6 18l1.6-1.6M16.4 7.6L18 6" />
  </Svg>
);
export const IconTray = (p: P) => <Svg {...p}><path d="M4 13.5l2.5-8h11l2.5 8v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" /><path d="M4 13.5h4.5l1 2h5l1-2H20" /></Svg>;
