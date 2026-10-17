import type { Bridge } from "../bridge/types";
import { THEMES, type ThemeName } from "./themes";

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
  root.dataset.theme = name;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme.palette.appBackground);
}
