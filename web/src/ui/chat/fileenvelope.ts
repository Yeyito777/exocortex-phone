/**
 * `<exocortex_file name_base64="…" size_bytes="N" truncated="true|false">…</exocortex_file>`
 * envelopes that the phone composer puts into user text for attached documents
 * (old app: Core/ChatModels.swift `userContent`). The transcript shows them as
 * file chips; the body is the extracted text the model saw (PAR-114).
 */
import { trimNewlines } from "./newlines";
import { inlineDocuments, trailingDocuments } from "../../util/file-envelopes";

export type UserPart = { kind: "text"; text: string } | { kind: "file"; name: string; sizeBytes: number; truncated: boolean; body: string };

const ENVELOPE = /<exocortex_file name_base64="([^"]*)" size_bytes="(\d+)"(?: truncated="(true|false)")?[^>]*>([\s\S]*?)<\/exocortex_file>/g;

function decodeName(b64: string): string {
  try {
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const name = new TextDecoder().decode(bytes).trim();
    return name || "Attached file";
  } catch {
    return "Attached file";
  }
}

/** Split user text into visible text runs and file envelopes, in order. */
export function splitUserText(text: string): UserPart[] {
  if (!text.includes("<exocortex_file ")) {
    const t = text.trim();
    return t ? [{ kind: "text", text: t }] : [];
  }
  const parts: UserPart[] = [];
  let cursor = 0;
  const pushText = (s: string) => { const t = s.trim(); if (t) parts.push({ kind: "text", text: t }); };
  const documents = trailingDocuments(text);
  for (const m of documents ?? inlineDocuments(text, ENVELOPE)) {
    pushText(text.slice(cursor, m.index));
    const name = decodeName(m[1] ?? "");
    // The body starts with "[Attached file: name]"; the rest is the extracted text.
    const body = documents ? m[4]! : trimNewlines((m[4] ?? "").replace(/^\s*\[Attached file: [^\n]*\]\n?/, ""));
    parts.push({ kind: "file", name, sizeBytes: Number(m[2] ?? 0), truncated: m[3] === "true", body });
    cursor = m.index + m[0].length;
  }
  pushText(text.slice(cursor));
  return parts;
}

/** User text without envelopes (copy/search/export use the visible text plus a file marker). */
export function plainUserText(text: string): string {
  return splitUserText(text).map((p) => (p.kind === "text" ? p.text : `[file: ${p.name}]`)).join("\n\n");
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1000) return `${n} bytes`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1000;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) { v /= 1000; u += 1; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")} ${units[u]}`;
}
