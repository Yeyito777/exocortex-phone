/**
 * The three canonical Exocortex palettes (tui/src/themes; native projection in
 * the previous iPhone app's ExocortexTheme.swift). Values are exact.
 * Each token becomes a CSS custom property `--<kebab-token>` (see apply.ts).
 */
export type ThemeName = "whale" | "cerberus" | "tonikawa";

export interface Palette {
  accent: string;
  secondaryAccent: string;
  link: string;
  text: string;
  muted: string;
  error: string;
  warning: string;
  success: string;
  tool: string;
  goal: string;
  appBackground: string;
  sidebarBackground: string;
  surfaceBackground: string;
  selectionBackground: string;
  userMessageBackground: string;
  automatedUserBackground: string;
  border: string;
  borderFocused: string;
  notificationBackground: string;
  notificationForeground: string;
  textSelection: string;
  searchBackground: string;
  searchForeground: string;
}

export interface Theme {
  name: ThemeName;
  label: string;
  summary: string;
  palette: Palette;
  statusBarStyle: "light" | "dark";
}

export const THEMES: Record<ThemeName, Theme> = {
  whale: {
    name: "whale",
    label: "Whale",
    summary: "Deep blue and cyan",
    statusBarStyle: "light",
    palette: {
      accent: "#1d9bf0",
      secondaryAccent: "#48cae4",
      link: "#48cae4",
      text: "#ffffff",
      muted: "#646464",
      error: "#ff453a",
      warning: "#ffd60a",
      success: "#50c878",
      tool: "#bf5af2",
      goal: "#c792ea",
      appBackground: "#00050f",
      sidebarBackground: "#030814",
      surfaceBackground: "#090d35",
      selectionBackground: "#0f193c",
      userMessageBackground: "#090d35",
      automatedUserBackground: "#0e1f2c",
      border: "#555555",
      borderFocused: "#1c94e5",
      notificationBackground: "#c62828",
      notificationForeground: "#ffffff",
      textSelection: "#4f5258",
      searchBackground: "#fce094",
      searchForeground: "#00050f",
    },
  },
  cerberus: {
    name: "cerberus",
    label: "Cerberus",
    summary: "Red accents on charcoal",
    statusBarStyle: "light",
    palette: {
      accent: "#d32f2f",
      secondaryAccent: "#ff6b6b",
      link: "#ef9a9a",
      text: "#e0e0e0",
      muted: "#666666",
      error: "#f44336",
      warning: "#ffa726",
      success: "#66bb6a",
      tool: "#b06464",
      goal: "#c792ea",
      appBackground: "#141414",
      sidebarBackground: "#1a1a1a",
      surfaceBackground: "#252525",
      selectionBackground: "#333333",
      userMessageBackground: "#252525",
      automatedUserBackground: "#1d262b",
      border: "#555555",
      borderFocused: "#d32f2f",
      notificationBackground: "#b71c1c",
      notificationForeground: "#ffffff",
      textSelection: "#4a4a4a",
      searchBackground: "#fce094",
      searchForeground: "#141414",
    },
  },
  tonikawa: {
    name: "tonikawa",
    label: "Tonikawa",
    summary: "Rose and lavender on plum",
    statusBarStyle: "light",
    palette: {
      accent: "#e47fac",
      secondaryAccent: "#b99ad8",
      link: "#e47fac",
      text: "#eee9ed",
      muted: "#8d808a",
      error: "#e06c75",
      warning: "#d6a65d",
      success: "#87b695",
      tool: "#b99ad8",
      goal: "#c792ea",
      appBackground: "#131116",
      sidebarBackground: "#17131a",
      surfaceBackground: "#211a21",
      selectionBackground: "#302331",
      userMessageBackground: "#211a21",
      automatedUserBackground: "#242031",
      border: "#655b63",
      borderFocused: "#e47fac",
      notificationBackground: "#a94371",
      notificationForeground: "#fff7fb",
      textSelection: "#503749",
      searchBackground: "#d8b56f",
      searchForeground: "#1a1519",
    },
  },
};

export const DEFAULT_THEME: ThemeName = "whale";

export function isThemeName(v: unknown): v is ThemeName {
  return v === "whale" || v === "cerberus" || v === "tonikawa";
}

/** Map a daemon notice colour name (or raw colour) to a CSS colour. */
export function noticeColor(color: string | undefined): string | undefined {
  if (!color) return undefined;
  switch (color) {
    case "error": return "var(--error)";
    case "warning": return "var(--warning)";
    case "muted": return "var(--muted)";
    case "success": return "var(--success)";
    default: return /^#[0-9a-f]{3,8}$/i.test(color) ? color : undefined;
  }
}
