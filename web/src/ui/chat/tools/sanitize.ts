// Ported from Exocortex tui/src/terminaltext.ts (keep in sync).
export function sanitizeUntrustedText(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/\x1b/g, "␛")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "�");
}
