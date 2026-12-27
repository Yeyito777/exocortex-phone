/**
 * The phone writes documents as a trailing list with blank lines between
 * them. A closing tag can itself be part of a document (e.g. source code).
 * Only the end of the message or a complete next header ends a body.
 * Return null for other layouts so callers can still read older inline files.
 */
const HEADER = /<exocortex_file name_base64="([^"\n]*)" size_bytes="(\d+)" truncated="(true|false)">\n\[Attached file: [^\n]*\]\n/;
// A neighbouring legacy envelope can omit truncated and the filename line.
const INLINE_HEADER = /<exocortex_file name_base64="[^"]*" size_bytes="\d+"[^>]*>/;
const END = "</exocortex_file>";
const ENVELOPE = new RegExp(HEADER.source + /([\s\S]*?)\n/.source + END + "(?=$|\n\n" + INLINE_HEADER.source + ")", "g");

export function trailingDocuments(text: string): RegExpExecArray[] | null {
  if (!text.endsWith("\n" + END)) return null;
  const files = [...text.matchAll(ENVELOPE)];
  if (!files.length) return null;
  // A literal tag fragment in the prompt needn't be an older inline file.
  const earlierEnd = text.lastIndexOf(END, files[0]!.index);
  if (earlierEnd >= 0 && INLINE_HEADER.test(text.slice(0, earlierEnd))) return null;
  let end = -1;
  for (const file of files) {
    if (end >= 0 && file.index !== end + 2) return null;
    end = file.index + file[0].length;
  }
  return end === text.length ? files : null;
}

/** Never rescan the rest of a long, incomplete sample for every header. */
export function inlineDocuments(text: string, pattern: RegExp, close = END) {
  const last = text.lastIndexOf(close);
  return last < 0 ? [] : text.slice(0, last + close.length).matchAll(pattern);
}
