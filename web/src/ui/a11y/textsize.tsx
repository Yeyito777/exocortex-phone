/**
 * Text size (Dynamic Type, PAR-360). iOS gives a web view no Dynamic Type
 * signal, so the app has its own setting with the same steps; it sets
 * `--text-scale` on the root, which every font size in the app multiplies by
 * (component CSS uses `calc(Npx * var(--text-scale))`; text-size.css scales the
 * remaining fixed sizes). Touch targets grow with it where text needs room.
 */
import { useLayoutEffect } from "preact/hooks";
import { useApp } from "../context";
import "./text-size.css";

export const TEXT_SIZES: readonly { label: string; scale: number }[] = [
  { label: "Extra small", scale: 0.82 },
  { label: "Small", scale: 0.9 },
  { label: "Default", scale: 1 },
  { label: "Large", scale: 1.12 },
  { label: "Extra large", scale: 1.24 },
  { label: "XXL", scale: 1.36 },
  { label: "Accessibility 1", scale: 1.6 },
  { label: "Accessibility 2", scale: 1.9 },
  { label: "Accessibility 3", scale: 2.25 },
];
/** Index of "Default" (settings store the step relative to it). */
export const DEFAULT_TEXT_STEP = 2;

export function textScale(step: number | undefined): number {
  const i = Math.max(0, Math.min(TEXT_SIZES.length - 1, DEFAULT_TEXT_STEP + Math.round(step ?? 0)));
  return TEXT_SIZES[i]!.scale;
}

export function applyTextScale(scale: number): void {
  const root = document.documentElement;
  root.style.setProperty("--text-scale", String(scale));
  root.classList.toggle("text-large", scale > 1.3);
}

/** The current text scale (re-renders when the setting changes), for layout computed in JS. */
export function useTextScale(): number {
  return textScale(useApp().settings.value.value.textSize);
}

/** Keeps `--text-scale` in sync with the setting (mounted once in Root, before the first paint). */
export function TextSizeController() {
  const app = useApp();
  const step = app.settings.value.value.textSize;
  useLayoutEffect(() => applyTextScale(textScale(step)), [step]);
  return null;
}
