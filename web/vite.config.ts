import { execSync } from "node:child_process";
import { defineConfig, type Plugin } from "vite";

/** Minimum native shell build this bundle needs (raise only for new bridge methods it requires). */
const MIN_SHELL_BUILD = 100;

function gitVersion(): { short: string; dirty: boolean } {
  try {
    const short = execSync("git rev-parse --short=7 HEAD", { cwd: import.meta.dirname }).toString().trim();
    const dirty = execSync("git status --porcelain -- .", { cwd: import.meta.dirname }).toString().trim().length > 0;
    return { short, dirty };
  } catch {
    return { short: "nogit", dirty: false };
  }
}

function bundleVersion(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}`;
  const time = `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  const { short, dirty } = gitVersion();
  return `${date}.${time}-${short}${dirty ? "-dirty" : ""}`;
}

const now = new Date();
const version = process.env.EXO_BUNDLE_VERSION ?? bundleVersion(now);

/** Writes dist/bundle.json — read by scripts/publish.ts and the dev bridge. */
function bundleInfo(): Plugin {
  return {
    name: "exo-bundle-info",
    apply: "build",
    generateBundle() {
      const info = { version, createdAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"), minShellBuild: MIN_SHELL_BUILD };
      this.emitFile({ type: "asset", fileName: "bundle.json", source: JSON.stringify(info, null, 2) + "\n" });
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [bundleInfo()],
  define: {
    __BUNDLE_VERSION__: JSON.stringify(version),
  },
  build: {
    target: "safari17",
    outDir: "dist",
    emptyOutDir: true,
    assetsDir: "assets",
    sourcemap: false,
    cssCodeSplit: true,
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 600,
  },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.EXO_VITE_PORT ?? "5173"),
    strictPort: true,
    proxy: {
      "/__bridge": { target: `ws://127.0.0.1:${process.env.EXO_BRIDGE_PORT ?? "5199"}`, ws: true },
      "/__dev": { target: `http://127.0.0.1:${process.env.EXO_BRIDGE_PORT ?? "5199"}` },
    },
  },
});
