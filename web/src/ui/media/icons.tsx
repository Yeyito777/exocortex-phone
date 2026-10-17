/** Icons for attachments, voice, the image viewer and queue/rewind actions (24×24 grid, currentColor). */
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

export const IconMic = (p: P) => <Svg {...p}><rect x="9" y="3.5" width="6" height="11" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5" /></Svg>;
export const IconPause = (p: P) => <Svg {...p}><rect x="7" y="5.5" width="3.2" height="13" rx="0.8" fill="currentColor" stroke="none" /><rect x="13.8" y="5.5" width="3.2" height="13" rx="0.8" fill="currentColor" stroke="none" /></Svg>;
export const IconPlay = (p: P) => <Svg {...p}><path d="M8 5.5v13l10.5-6.5z" fill="currentColor" stroke="none" /></Svg>;
export const IconPhoto = (p: P) => <Svg {...p}><rect x="3.5" y="5" width="17" height="14" rx="1.5" /><circle cx="9" cy="10" r="1.7" /><path d="M20.5 15.5l-4.5-4.5-7.5 8" /></Svg>;
export const IconCamera = (p: P) => <Svg {...p}><path d="M4 8.5a1 1 0 0 1 1-1h2.6l1.6-2.2h5.6l1.6 2.2H19a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" /><circle cx="12" cy="13" r="3.4" /></Svg>;
export const IconDoc = (p: P) => <Svg {...p}><path d="M6.5 3.5h7l4 4v13h-11z" /><path d="M13.5 3.5v4h4M9 12h6M9 15.5h6" /></Svg>;
export const IconPaste = (p: P) => <Svg {...p}><rect x="5.5" y="5" width="13" height="15.5" rx="1.5" /><path d="M9 5V3.5h6V5M9 11h6M9 14.5h4" /></Svg>;
export const IconShare = (p: P) => <Svg {...p}><path d="M12 3.5v11M8 7.5l4-4 4 4M7 10.5H5.5v10h13v-10H17" /></Svg>;
export const IconSave = (p: P) => <Svg {...p}><path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 20h14" /></Svg>;
export const IconPencil = (p: P) => <Svg {...p}><path d="M4.5 19.5l1-4 10-10 3 3-10 10z" /><path d="M13.5 7.5l3 3" /></Svg>;
export const IconRewind = (p: P) => <Svg {...p}><path d="M9 14L4.5 9.5 9 5" /><path d="M4.5 9.5H15a4.5 4.5 0 0 1 0 9h-3" /></Svg>;
export const IconMoveUp = (p: P) => <Svg {...p}><path d="M12 19V6M6.5 11.5L12 6l5.5 5.5" /></Svg>;
export const IconMoveDown = (p: P) => <Svg {...p}><path d="M12 5v13M6.5 12.5L12 18l5.5-5.5" /></Svg>;
export const IconWarning = (p: P) => <Svg {...p}><path d="M12 4l9 15.5H3z" fill="currentColor" stroke="none" /><path d="M12 10v4.5M12 17v.01" stroke="var(--app-background)" stroke-width="2" /></Svg>;
export const IconReplay = (p: P) => <Svg {...p}><path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5V9H9" /></Svg>;
export const IconBackground = (p: P) => <Svg {...p}><rect x="4" y="4" width="11" height="11" rx="1.5" /><path d="M9 20h10a1 1 0 0 0 1-1V9" /></Svg>;
