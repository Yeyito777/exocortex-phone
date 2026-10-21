/**
 * Playwright WebKit with an iPhone 13 profile (390×844, DPR 3, touch) against
 * the dev bridge (`bun run serve:dist` or `bun run dev`). Screenshots go to
 * web/.artifacts/.
 *
 * Hosts that cannot run Playwright's WebKit build (whale is Arch; it needs
 * Ubuntu 20.04 libraries) can set EXO_E2E_CHROMIUM=<chrome executable> to use
 * Chromium with the same profile instead. Layout is close, not WebKit-exact.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, devices, webkit, type Browser, type BrowserContext, type Page } from "playwright-core";
import { ARTIFACTS } from "./daemon";

export const BASE_URL = process.env.EXO_WEB_URL ?? "http://127.0.0.1:5199/";

export interface Session {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  logs: string[];
  shot(name: string): Promise<string>;
  close(): Promise<void>;
}

export async function openPhone(query = "safe=47,34"): Promise<Session> {
  mkdirSync(ARTIFACTS, { recursive: true });
  const headless = process.env.HEADED ? false : true;
  const chromiumPath = process.env.EXO_E2E_CHROMIUM;
  const browser = chromiumPath ? await chromium.launch({ headless, executablePath: chromiumPath }) : await webkit.launch({ headless });
  const context = await browser.newContext({ ...devices["iPhone 13"] });
  const page = await context.newPage();
  const logs: string[] = [];
  page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
  page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
  await page.goto(`${BASE_URL}?${query}`);
  return {
    browser,
    context,
    page,
    logs,
    async shot(name) {
      const path = join(ARTIFACTS, `${name}.png`);
      await page.screenshot({ path });
      return path;
    },
    async close() {
      await context.close();
      await browser.close();
    },
  };
}

/** Swipe horizontally with touch events (WebKit scroll-snap paging). */
export async function swipe(page: Page, dx: number): Promise<void> {
  await page.evaluate((dx) => {
    const pager = document.querySelector<HTMLElement>(".pager")!;
    pager.scrollBy({ left: -dx, behavior: "smooth" });
  }, dx);
  await page.waitForTimeout(600);
}
