/** Icons used by the transcript / reader features (same 24×24 stroke style as ui/icons.tsx). */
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

export const IconChevronUp = (p: P) => <Svg {...p}><path d="M6 15l6-6 6 6" /></Svg>;
export const IconShare = (p: P) => <Svg {...p}><path d="M12 4v11M8 8l4-4 4 4" /><path d="M6 11.5H5a1 1 0 0 0-1 1V19a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6.5a1 1 0 0 0-1-1h-1" /></Svg>;
export const IconInfo = (p: P) => <Svg {...p}><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5.5M12 7.6v.1" /></Svg>;
export const IconDoc = (p: P) => <Svg {...p}><path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20z" /><path d="M14 3.5V8h4M9.5 12h5M9.5 15h5M9.5 18h3" /></Svg>;
export const IconOpen = (p: P) => <Svg {...p}><path d="M14 4.5h5.5V10M19.5 4.5L11 13M17 14v5a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1V8.5a1 1 0 0 1 1-1H10" /></Svg>;
export const IconWrap = (p: P) => <Svg {...p}><path d="M4 6h16M4 12h13a3 3 0 0 1 0 6h-4M4 18h5" /><path d="M14.5 16l-2 2 2 2" /></Svg>;
export const IconExport = (p: P) => <Svg {...p}><path d="M6 3.5h8l4 4v12.5a.5.5 0 0 1-.5.5h-11a.5.5 0 0 1-.5-.5z" /><path d="M12 10v7M9 14l3 3 3-3" /></Svg>;
export const IconLink = (p: P) => <Svg {...p}><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></Svg>;
export const IconFile = (p: P) => <Svg {...p}><path d="M6.5 3.5h7l4 4V20a.5.5 0 0 1-.5.5H6.5A.5.5 0 0 1 6 20V4a.5.5 0 0 1 .5-.5z" /><path d="M13.5 3.5V8h4" /></Svg>;
export const IconFolderSmall = (p: P) => <Svg {...p}><path d="M3.5 6.5a1 1 0 0 1 1-1h4.6l2 2.2h8.4a1 1 0 0 1 1 1v9.8a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1z" /></Svg>;
