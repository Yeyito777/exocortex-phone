/** bun e2e/montage.ts out.png a.png b.png … — side-by-side contact sheet of artifacts (for review). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { webkit } from "playwright-core";
import { ARTIFACTS } from "./daemon";
const [out, ...names] = process.argv.slice(2);
const imgs = names.map((n) => `<figure><img src="data:image/png;base64,${readFileSync(join(ARTIFACTS, n)).toString("base64")}"><figcaption>${n}</figcaption></figure>`).join("");
const b = await webkit.launch();
const pg = await b.newPage({ viewport: { width: names.length * 400, height: 880 } });
await pg.setContent(`<style>body{margin:0;display:flex;gap:10px;background:#777;font:11px monospace}figure{margin:0;width:390px}img{width:390px;height:844px;display:block}figcaption{color:#fff}</style>${imgs}`);
await pg.screenshot({ path: join(ARTIFACTS, out!) });
await b.close();
