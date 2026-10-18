import type { Bridge } from "../bridge/types";
import { THEMES, type ThemeName } from "./themes";

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

/** Text on an accent fill (primary buttons, chips): white or the app background, whichever reads better. */
export function onAccent(accent: string, background: string): string {
  return contrast(accent, "#ffffff") >= contrast(accent, background) ? "#ffffff" : background;
}

function kebab(s: string): string {
  return s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/** Write the palette as CSS custom properties and tell the shell the background/status bar. */
export function applyTheme(name: ThemeName, bridge?: Bridge): void {
  const theme = THEMES[name];
  bridge?.send("shell.setAppearance", { backgroundColor: theme.palette.appBackground, statusBarStyle: theme.statusBarStyle });
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  for (const [token, value] of Object.entries(theme.palette)) root.style.setProperty(`--${kebab(token)}`, value);
  root.style.setProperty("--on-accent", onAccent(theme.palette.accent, theme.palette.appBackground));
  root.dataset.theme = name;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme.palette.appBackground);
}
