/** `?debug` in the URL enables diagnostic console logs (`dlog`) and debug globals. */
export const DEBUG = typeof location !== "undefined" && new URLSearchParams(location.search).has("debug");

export function dlog(...args: unknown[]): void {
  if (DEBUG) console.log(...args);
}
