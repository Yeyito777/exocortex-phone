/**
 * Rarely used screens and sheets live in their own chunks (Vite splits at
 * `import()`), so a cold start parses only what the first frame needs. Wrap
 * the loader once per module and open through it:
 *
 *   const sheet = lazy(() => import("./Accounts"));
 *   export const openAccounts = (app: App) => openLazy(sheet, (m) => m.openAccountsSheet(app));
 *
 * Every chunk registered here is prefetched one by one once the app is idle
 * after boot (`preloadLazyChunks`), so the first tap rarely waits.
 */
type Loader<M> = () => Promise<M>;

const registered: Loader<unknown>[] = [];
let reportFailure: (message: string) => void = (m) => console.error(m);

export function lazy<M>(load: Loader<M>): Loader<M> {
  let pending: Promise<M> | null = null;
  const get = () => (pending ??= load().catch((err: unknown) => { pending = null; throw err; }));
  registered.push(get);
  return get;
}

/** Load (if needed) and run `use`; a failed load shows one error toast. */
export function openLazy<M>(get: Loader<M>, use: (m: M) => void): void {
  get().then(use, (err: unknown) => reportFailure(`Could not open: ${err instanceof Error ? err.message : String(err)}`));
}

/** The App's toast (set once by Root). */
export function setLazyFailureReporter(f: (message: string) => void): void {
  reportFailure = f;
}

/** Prefetch every lazy chunk sequentially in idle time (after the first render and connect). */
export function preloadLazyChunks(): void {
  const idle = (f: () => void) => ("requestIdleCallback" in window ? requestIdleCallback(f, { timeout: 2000 }) : setTimeout(f, 200));
  let i = 0;
  const next = () => {
    const get = registered[i++];
    if (!get) return;
    idle(() => { void get().catch(() => {}).finally(next); });
  };
  next();
}
