/**
 * The phone writes documents as a trailing list with blank lines between
 * them. A closing tag can itself be part of a document (e.g. source code).
 * Only the end of the message or the next envelope ends an extracted body.
 * Return null for other layouts so callers can still read older inline files.
 */
const ENVELOPE = /<exocortex_file name_base64="([^"\n]*)" size_bytes="(\d+)" truncated="(true|false)">\n\[Attached file: [^\n]*\]\n([\s\S]*?)\n<\/exocortex_file>(?=$|\n\n<exocortex_file name_base64=")/g;

export function trailingDocuments(text: string): RegExpExecArray[] | null {
  if (!text.endsWith("\n</exocortex_file>")) return null;
  const files = [...text.matchAll(ENVELOPE)];
  if (!files.length || files[0]!.index !== text.indexOf("<exocortex_file ")) return null;
  let end = -1;
  for (const file of files) {
    if (end >= 0 && file.index !== end + 2) return null;
    end = file.index + file[0].length;
  }
  return end === text.length ? files : null;
}
