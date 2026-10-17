// scripts/publish.ts against a temp state dir, both locally and through a fake
// `ssh` that runs the remote command with sh on this machine.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256, tempStateDir } from "./helpers.ts";

const PUBLISH = resolve(import.meta.dir, "../../scripts/publish.ts");

let work: string;
let state: string;

beforeEach(async () => {
  work = await tempStateDir();
  state = join(work, "state");
  await mkdir(state);
  const fakeSsh = join(work, "fake-ssh");
  // Drop ssh options and the host; run the command string like sshd would.
  await writeFile(
    fakeSsh,
    `#!/bin/sh\nwhile [ "$1" = "-o" ]; do shift 2; done\nshift\nexec sh -c "$*"\n`,
  );
  await chmod(fakeSsh, 0o755);
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

async function dist(name: string, files: Record<string, string>) {
  const d = join(work, name);
  for (const [p, c] of Object.entries(files)) {
    await mkdir(join(d, p, ".."), { recursive: true });
    await writeFile(join(d, p), c);
  }
  return d;
}

type Mode = "local" | "ssh";

async function run(mode: Mode, ...args: string[]) {
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete env.EXO_PHONE_STATE_DIR;
  if (mode === "local") env.EXO_PHONE_STATE_DIR = state;
  else {
    env.EXO_PHONE_SSH = join(work, "fake-ssh");
    env.EXO_PHONE_REMOTE_STATE_DIR = state;
  }
  const p = Bun.spawn(["bun", PUBLISH, mode === "local" ? "--local" : "--ssh", ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

const current = async () => JSON.parse(await readFile(join(state, "current.json"), "utf8")).version;

for (const mode of ["local", "ssh"] as Mode[]) {
  describe(`publish (${mode})`, () => {
    test("publish, dedupe, republish, collision, rollback, status", async () => {
      const d1 = await dist("d1", {
        "index.html": "<p>one</p>",
        "assets/app.js": "console.log(1)",
        "bundle.json": JSON.stringify({ version: "20261017.100000-aaaaaaa", createdAt: "2026-10-17T10:00:00Z", minShellBuild: 2 }),
      });
      let r = await run(mode, "--dist", d1, "--notes", "first");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      expect(r.out).toContain("uploading 3/3 objects");
      expect(await current()).toBe("20261017.100000-aaaaaaa");
      const m1 = JSON.parse(await readFile(join(state, "releases/20261017.100000-aaaaaaa.json"), "utf8"));
      expect(m1).toMatchObject({ schema: 1, minShellBuild: 2, applyImmediately: false, notes: "first", entry: "index.html" });
      expect(m1.files.map((f: any) => f.path)).toEqual(["assets/app.js", "bundle.json", "index.html"]);
      for (const f of m1.files) expect(sha256(await readFile(join(state, "objects", f.sha256)))).toBe(f.sha256);
      expect(existsSync(join(state, "objects", ".incoming-" + "x"))).toBe(false);

      // Same dist again: no-op.
      r = await run(mode, "--dist", d1);
      expect(r.code).toBe(0);
      expect(r.out).toContain("already current");

      // New release sharing app.js: only changed objects go up.
      const d2 = await dist("d2", {
        "index.html": "<p>two</p>",
        "assets/app.js": "console.log(1)",
        "bundle.json": JSON.stringify({ version: "20261017.110000-bbbbbbb" }),
      });
      r = await run(mode, "--dist", d2, "--apply-immediately", "--min-shell", "3");
      expect(r.code).toBe(0);
      expect(r.out).toContain("uploading 2/3 objects");
      expect(await current()).toBe("20261017.110000-bbbbbbb");
      const m2 = JSON.parse(await readFile(join(state, "releases/20261017.110000-bbbbbbb.json"), "utf8"));
      expect(m2).toMatchObject({ applyImmediately: true, minShellBuild: 3 });

      // Same version, different content: refused, current untouched.
      const d3 = await dist("d3", {
        "index.html": "<p>three</p>",
        "bundle.json": JSON.stringify({ version: "20261017.110000-bbbbbbb" }),
      });
      r = await run(mode, "--dist", d3);
      expect(r.code).toBe(1);
      expect(r.err).toContain("already exists with different files");

      // List.
      r = await run(mode, "--list");
      expect(r.code).toBe(0);
      expect(r.out.indexOf("* 20261017.110000-bbbbbbb")).toBeLessThan(r.out.indexOf("  20261017.100000-aaaaaaa"));

      // Rollback.
      r = await run(mode, "--rollback", "20261017.100000-aaaaaaa");
      expect(r.code).toBe(0);
      expect(await current()).toBe("20261017.100000-aaaaaaa");
      r = await run(mode, "--rollback", "nope");
      expect(r.code).toBe(1);
      expect(await current()).toBe("20261017.100000-aaaaaaa");

      // Rollback to a release with a missing object is refused.
      const lost = m2.files.find((f: any) => f.path === "index.html").sha256;
      await unlink(join(state, "objects", lost));
      r = await run(mode, "--rollback", "20261017.110000-bbbbbbb");
      expect(r.code).toBe(1);
      expect(r.err).toContain("missing");
      expect(await current()).toBe("20261017.100000-aaaaaaa");

      // Status with a device report.
      await writeFile(
        join(state, "reports.jsonl"),
        JSON.stringify({ at: "2026-10-17T10:01:00Z", device: "iPhone 15", shellBuild: 3, bundleVersion: "20261017.100000-aaaaaaa", event: "booted" }) + "\n",
      );
      r = await run(mode, "--status");
      expect(r.code).toBe(0);
      expect(r.out).toContain("current release: 20261017.100000-aaaaaaa");
      expect(r.out).toContain("iPhone 15 booted 20261017.100000-aaaaaaa at 2026-10-17T10:01:00Z");
      expect(r.out).toContain("✓ running current");
      r = await run(mode, "--reports", "5");
      expect(r.out).toContain("booted");
    });

    test("generated version when bundle.json is absent; dist without index.html fails", async () => {
      const d = await dist("d", { "index.html": "x" });
      let r = await run(mode, "--dist", d);
      expect(r.code).toBe(0);
      expect(await current()).toMatch(/^\d{8}\.\d{6}-[0-9a-f]{7}(-dirty)?$|^\d{8}\.\d{6}-nogit$/);
      const bad = await dist("bad", { "app.js": "x" });
      r = await run(mode, "--dist", bad);
      expect(r.code).toBe(1);
      expect(r.err).toContain("no index.html");
    });
  });
}
