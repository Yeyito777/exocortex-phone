/**
 * Cold-start profile (ops/startup.ts marks) at phone-like CPU and link speed.
 *
 *   bun run build
 *   bun dev/bridge-server.ts --port 5363 --serve dist --storage /tmp/sp --daemon-socket <sock> \
 *     --link-kbps 8000 --link-rtt 60 --ssh-connect-ms 400 &
 *   EXO_E2E_CHROMIUM=… EXO_WEB_URL=http://127.0.0.1:5363/ bun e2e/startup-profile.ts --conv <id> [--runs 3] [--cpu 2]
 *
 * Run 0 seeds the caches (opens --conv, waits, flushes); runs 1..N are cold
 * boots on those caches. Opening a conversation is a read: pick one that is not
 * unread (loading clears unread). Prints each stage (ms since page start) and the median.
 */
import { chromium, devices } from "playwright-core";

const argv = process.argv.slice(2);
const opt = (name: string, fallback?: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback; };
const convId = opt("conv");
const runs = Number(opt("runs", "3"));
const cpu = Number(opt("cpu", "2"));
const url = process.env.EXO_WEB_URL ?? "http://127.0.0.1:5363/";
const browser = await chromium.launch({ headless: true, executablePath: process.env.EXO_E2E_CHROMIUM });

type Result = { marks: Record<string, number>; detail: Record<string, unknown> };

async function boot(seed: boolean): Promise<Result> {
  const context = await browser.newContext({ ...devices["iPhone 13"] });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  await page.goto(`${url}?safe=47,34`);
  await page.waitForFunction(() => (window as any).__exoApp?.client.status.value === "ready" && (window as any).__exoApp.sidebar.loaded.value, null, { timeout: 90_000 });
  if (seed && convId) {
    await page.evaluate((id) => (window as any).__exoApp.openConversation(id), convId);
    await page.waitForFunction((id) => (window as any).__exoApp.transcripts.peek(id)?.current.loaded, convId, { timeout: 60_000 });
    await page.waitForTimeout(4000);
  }
  if (!seed) {
    await page.waitForFunction(() => { const s = (window as any).__exoStartup; return s && (s.reported || "chatPaint" in s.marks); }, null, { timeout: 60_000 }).catch(() => {});
  }
  await page.waitForTimeout(1500);
  const out = await page.evaluate(() => {
    const s = (window as any).__exoStartup;
    const app = (window as any).__exoApp;
    const inbound = { kb: Math.round(app.client.inbound.chars / 1024), largestKB: Object.fromEntries([...app.client.inbound.largest].map(([k, v]: [string, number]) => [k, Math.round(v / 1024)] as [string, number]).filter(([, v]) => v > 0)) };
    return { marks: { ...s.marks }, detail: { ...JSON.parse(JSON.stringify(s.detail)), inbound, sidebarSize: app.sidebar.authConversations.peek().size } };
  });
  await page.evaluate(() => (window as any).__exoApp.flush?.());
  await page.waitForTimeout(800);
  await context.close();
  return out;
}

await boot(true);
const results: Result[] = [];
for (let i = 0; i < runs; i++) {
  const r = await boot(false);
  results.push(r);
  console.log(`run ${i + 1}: ${Object.entries(r.marks).map(([k, v]) => `${k} ${v}`).join(" · ")}`);
  console.log(`   hydrate ${JSON.stringify(r.detail.hydrate)} sidebarRows ${JSON.stringify(r.detail.sidebarRows ?? null)}`);
  console.log(`   inbound ${JSON.stringify(r.detail.inbound)} sidebar ${r.detail.sidebarSize} rows`);
}
const stages = [...new Set(results.flatMap((r) => Object.keys(r.marks)))];
const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
console.log("median:", stages.map((k) => `${k} ${median(results.map((r) => r.marks[k]).filter((x): x is number => typeof x === "number"))}`).join(" · "));
await browser.close();
