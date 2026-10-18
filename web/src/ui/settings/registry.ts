/**
 * Settings sections. Extension point: `registerSettingsSection({ id, title, order, Component })`
 * from a module listed in ./all.ts (the settings page loads them as one lazy
 * chunk); sections render in `order`. A later registration with the same id replaces it.
 */
import type { ComponentType } from "preact";

export interface SettingsSection {
  id: string;
  title: string;
  order: number;
  Component: ComponentType;
}

const sections: SettingsSection[] = [];

export function registerSettingsSection(s: SettingsSection): void {
  const i = sections.findIndex((x) => x.id === s.id);
  if (i >= 0) sections[i] = s;
  else sections.push(s);
  sections.sort((a, b) => a.order - b.order);
}

export function settingsSections(): readonly SettingsSection[] {
  return sections;
}
