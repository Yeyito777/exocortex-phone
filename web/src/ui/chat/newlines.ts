/** Scan from the end. A trailing-newline regex retries every suffix of
 * a long interior run, stalling the transcript even for collapsed work. */
export function trimTrailingNewlines(text: string): string {
  let end = text.length;
  while (end && text.charCodeAt(end - 1) === 10) end--;
  return text.slice(0, end);
}

/** Keep indentation, spaces and interior line breaks verbatim. */
export function trimNewlines(text: string): string {
  return trimTrailingNewlines(text).replace(/^\n+/, "");
}
