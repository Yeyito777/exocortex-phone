#!/usr/bin/env bun
// Publish the web bundle to the update server's state dir on whale, and
// inspect / roll back releases. See docs/UPDATES.md ("Publishing").
//
// On whale this is local file I/O; anywhere else it goes over `ssh whale`
// (plain POSIX sh + tar on the far side, so it does not depend on whale's
// working copy being in sync).

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

const USAGE = `Usage: bun scripts/publish.ts [options]            (or: cd web && bun run publish -- [options])

Publish (default):
  --dist DIR            publish a prebuilt directory instead of running \`bun run build\` in web/
  --notes TEXT          release notes shown in --status / --list
  --apply-immediately   phone reloads into it as soon as it is staged
  --min-shell N         minimum native shell build (default: dist/bundle.json minShellBuild, else 1)
  --dry-run             build + hash + print the manifest, upload nothing

Inspect:
  --status              current release + what the phone(s) last reported
  --list                all releases, newest first (* = current)
  --reports [N]         newest N device reports (default 30)
  --rollback VERSION    point current at an existing release (all objects verified first)
  --json                machine-readable output for --status / --list / --reports

Target:
  --local               operate on the local state dir (default when run on whale)
  --ssh HOST            operate over ssh (default when not on whale; HOST default "whale")
  env EXO_PHONE_STATE_DIR         local state dir (default ~/.local/share/exocortex-phone)
  env EXO_PHONE_REMOTE_STATE_DIR  remote state dir (default $HOME/.local/share/exocortex-phone there)
  env EXO_PHONE_SSH               ssh binary (default /usr/bin/ssh)
`;

const SHA256_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const REPO = resolve(import.meta.dir, "..");

type FileEntry = { path: string; sha256: string; size: number };
type Manifest = {
  schema: 1;
  version: string;
  createdAt: string;
  minShellBuild: number;
  applyImmediately: boolean;
  notes: string;
  entry: string;
  files: FileEntry[];
};

class Fail extends Error {}
const fail = (msg: string): never => {
  throw new Fail(msg);
};

// ---------------------------------------------------------------------------
// Backends

interface Backend {
  describe: string;
  /** File contents relative to the state dir, or null if absent. */
  read(rel: string): Promise<string | null>;
  missingObjects(hashes: string[]): Promise<string[]>;
  uploadObjects(objects: { sha256: string; abs: string }[]): Promise<void>;
  /**
   * Verify every object exists, write the manifest (unless `manifestText` is
   * null, meaning the release must already exist), then atomically point
   * current.json at it. Refuses to overwrite an existing release.
   */
  commit(version: string, hashes: string[], manifestText: string | null): Promise<void>;
  listReleaseTexts(): Promise<string[]>;
  reportLines(n: number): Promise<string[]>;
}

class LocalBackend implements Backend {
  constructor(readonly dir: string) {}
  get describe() {
    return `local ${this.dir}`;
  }
  private async ensure() {
    await mkdir(join(this.dir, "objects"), { recursive: true, mode: 0o700 });
    await mkdir(join(this.dir, "releases"), { recursive: true, mode: 0o700 });
  }
  async read(rel: string) {
    try {
      return await readFile(join(this.dir, rel), "utf8");
    } catch (err: any) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  }
  async missingObjects(hashes: string[]) {
    await this.ensure();
    return hashes.filter((h) => !existsSync(join(this.dir, "objects", h)));
  }
  async uploadObjects(objects: { sha256: string; abs: string }[]) {
    await this.ensure();
    for (const o of objects) {
      const bytes = await readFile(o.abs);
      if (sha256(bytes) !== o.sha256) fail(`${o.abs} changed while publishing`);
      const tmp = join(this.dir, "objects", `.incoming-${process.pid}-${o.sha256}`);
      await writeFile(tmp, bytes, { mode: 0o644 });
      await rename(tmp, join(this.dir, "objects", o.sha256));
    }
  }
  async commit(version: string, hashes: string[], manifestText: string | null) {
    await this.ensure();
    const missing = await this.missingObjects(hashes);
    if (missing.length) fail(`refusing to flip current: ${missing.length} object(s) missing, e.g. ${missing[0]}`);
    const releasePath = join(this.dir, "releases", `${version}.json`);
    if (manifestText !== null) {
      if (existsSync(releasePath)) fail(`release ${version} already exists`);
      const tmp = join(this.dir, "releases", `.${version}.json.tmp.${process.pid}`);
      await writeFile(tmp, manifestText, { mode: 0o644 });
      await rename(tmp, releasePath);
    } else if (!existsSync(releasePath)) {
      fail(`release ${version} not found`);
    }
    const tmp = join(this.dir, `.current.json.tmp.${process.pid}`);
    await writeFile(tmp, JSON.stringify({ version }) + "\n", { mode: 0o644 });
    await rename(tmp, join(this.dir, "current.json"));
  }
  async listReleaseTexts() {
    const dir = join(this.dir, "releases");
    if (!existsSync(dir)) return [];
    const names = (await readdir(dir)).filter((n) => n.endsWith(".json") && !n.startsWith("."));
    return Promise.all(names.map((n) => readFile(join(dir, n), "utf8")));
  }
  async reportLines(n: number) {
    const text = (await this.read("reports.jsonl")) ?? "";
    return text.split("\n").filter((l) => l.trim()).slice(-n);
  }
}

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

// Every remote script starts in the state dir. $1 is the state dir ("" = default).
const PRELUDE = `set -u
d="\${1:-$HOME/.local/share/exocortex-phone}"; shift
mkdir -p "$d/objects" "$d/releases" && cd "$d" || exit 1
`;

const REMOTE = {
  read: `[ -f "$1" ] || exit 44; cat -- "$1"`,
  missing: `while IFS= read -r h; do [ -f "objects/$h" ] || echo "$h"; done`,
  upload: `inc="objects/.incoming-$$"
rm -rf "$inc"; mkdir "$inc" || exit 1
trap 'rm -rf "$d/$inc"' EXIT
tar -xf - -C "$inc" || exit 1
if command -v sha256sum >/dev/null 2>&1; then sum=sha256sum; else sum="shasum -a 256"; fi
cd "$inc" || exit 1
bad=0
for f in *; do
  [ -f "$f" ] || continue
  s=$($sum < "$f" | cut -d' ' -f1)
  if [ "$s" = "$f" ]; then chmod 644 "$f" && mv -f "$f" "../$f" || bad=1
  else echo "hash mismatch after upload: $f" >&2; bad=1; fi
done
exit $bad`,
  commit: `v="$1"; shift
for h in "$@"; do [ -f "objects/$h" ] || { echo "refusing to flip current: object $h missing" >&2; exit 3; }; done
tmp="releases/.$v.json.tmp.$$"
cat > "$tmp" || exit 1
if [ -s "$tmp" ]; then
  if [ -e "releases/$v.json" ]; then rm -f "$tmp"; echo "release $v already exists" >&2; exit 4; fi
  chmod 644 "$tmp" && mv "$tmp" "releases/$v.json" || exit 1
else
  rm -f "$tmp"
  [ -f "releases/$v.json" ] || { echo "release $v not found" >&2; exit 5; }
fi
ctmp=".current.json.tmp.$$"
printf '{"version":"%s"}\\n' "$v" > "$ctmp" && chmod 644 "$ctmp" && mv -f "$ctmp" current.json`,
  list: `for f in releases/*.json; do [ -f "$f" ] || continue; cat -- "$f"; printf '\\n\\036\\n'; done`,
  reports: `[ -f reports.jsonl ] || exit 0; tail -n "$1" reports.jsonl`,
};

class SshBackend implements Backend {
  readonly ssh = process.env.EXO_PHONE_SSH || "/usr/bin/ssh";
  readonly remoteDir = process.env.EXO_PHONE_REMOTE_STATE_DIR || "";
  constructor(readonly host: string) {}
  get describe() {
    return `ssh ${this.host}:${this.remoteDir || "~/.local/share/exocortex-phone"}`;
  }
  private async run(
    script: string,
    args: string[],
    stdin?: Blob | string,
    okCodes: number[] = [0],
  ): Promise<{ code: number; stdout: string }> {
    const cmd = ["sh", "-c", shq(PRELUDE + script), "sh", shq(this.remoteDir), ...args.map(shq)].join(" ");
    // A short-lived shared connection: a publish is ~4 round trips.
    const sshOpts = ["BatchMode=yes", "ConnectTimeout=15", "ControlMaster=auto", "ControlPath=/tmp/exo-publish-%C", "ControlPersist=15"];
    const proc = Bun.spawn([this.ssh, ...sshOpts.flatMap((o) => ["-o", o]), this.host, cmd], {
      stdin: stdin === undefined ? "ignore" : typeof stdin === "string" ? new Blob([stdin]) : stdin,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (!okCodes.includes(code)) {
      const msg = stderr.trim().split("\n").filter((l) => !l.includes("_st_active")).join("\n");
      fail(`remote command failed on ${this.host} (exit ${code})${msg ? `: ${msg}` : ""}`);
    }
    return { code, stdout };
  }
  async read(rel: string) {
    const r = await this.run(REMOTE.read, [rel], undefined, [0, 44]);
    return r.code === 44 ? null : r.stdout;
  }
  async missingObjects(hashes: string[]) {
    if (!hashes.length) return [];
    const r = await this.run(REMOTE.missing, [], hashes.join("\n") + "\n");
    return r.stdout.split("\n").filter((h) => SHA256_RE.test(h));
  }
  async uploadObjects(objects: { sha256: string; abs: string }[]) {
    if (!objects.length) return;
    // One tar stream of files named by their hash; the far side re-verifies.
    const stage = await mkdtemp(join(tmpdir(), "exo-publish-"));
    try {
      for (const o of objects) await copyFile(o.abs, join(stage, o.sha256));
      const tarPath = join(stage, ".upload.tar");
      const tar = Bun.spawn(["tar", "--format", "ustar", "-cf", tarPath, "-C", stage, ...objects.map((o) => o.sha256)], {
        env: { ...process.env, COPYFILE_DISABLE: "1" },
        stderr: "pipe",
      });
      if ((await tar.exited) !== 0) fail(`tar failed: ${await new Response(tar.stderr).text()}`);
      await this.run(REMOTE.upload, [], Bun.file(tarPath));
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  async commit(version: string, hashes: string[], manifestText: string | null) {
    await this.run(REMOTE.commit, [version, ...hashes], manifestText ?? "");
  }
  async listReleaseTexts() {
    const r = await this.run(REMOTE.list, []);
    return r.stdout.split("\n\x1e\n").filter((t) => t.trim());
  }
  async reportLines(n: number) {
    const r = await this.run(REMOTE.reports, [String(n)]);
    return r.stdout.split("\n").filter((l) => l.trim());
  }
}

// ---------------------------------------------------------------------------
// Helpers

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function isoSeconds(d = new Date()): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function ago(iso: string | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "?";
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 0) return "in the future";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${(s / 3600).toFixed(1)}h ago`;
  return `${(s / 86400).toFixed(1)}d ago`;
}

function fmtBytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function git(args: string[]): string | null {
  const r = Bun.spawnSync(["git", "-C", REPO, ...args], { stdout: "pipe", stderr: "ignore" });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
}

function generateVersion(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}.${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  const sha = git(["rev-parse", "--short=7", "HEAD"]) ?? "nogit";
  const dirty = git(["status", "--porcelain", "--", "web"]) ? "-dirty" : "";
  return `${stamp}-${sha}${dirty}`;
}

async function walk(root: string): Promise<{ path: string; abs: string }[]> {
  const out: { path: string; abs: string }[] = [];
  async function rec(dir: string) {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      if (ent.name === ".DS_Store") continue;
      const abs = join(dir, ent.name);
      const st = await stat(abs); // follows symlinks
      if (st.isDirectory()) await rec(abs);
      else if (st.isFile()) out.push({ path: relative(root, abs).split(sep).join("/"), abs });
    }
  }
  await rec(root);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

function parseManifest(text: string): Manifest | null {
  try {
    const m = JSON.parse(text);
    return m && typeof m.version === "string" && Array.isArray(m.files) ? m : null;
  } catch {
    return null;
  }
}

async function currentVersion(b: Backend): Promise<string | null> {
  const text = await b.read("current.json");
  if (!text) return null;
  try {
    return JSON.parse(text).version ?? null;
  } catch {
    return null;
  }
}

async function loadRelease(b: Backend, version: string): Promise<Manifest | null> {
  if (!VERSION_RE.test(version)) fail(`invalid version "${version}"`);
  const text = await b.read(`releases/${version}.json`);
  return text ? parseManifest(text) : null;
}

const sameFiles = (a: FileEntry[], b: FileEntry[]) =>
  a.length === b.length && a.every((f, i) => f.path === b[i]!.path && f.sha256 === b[i]!.sha256);

const uniqueHashes = (m: Manifest) => [...new Set(m.files.map((f) => f.sha256))];

// ---------------------------------------------------------------------------
// Commands

type Opts = {
  dist?: string;
  notes: string;
  applyImmediately: boolean;
  minShell?: number;
  dryRun: boolean;
  json: boolean;
};

async function publish(b: Backend, o: Opts) {
  let dist: string;
  if (o.dist) {
    dist = resolve(o.dist);
  } else {
    const web = join(REPO, "web");
    if (!existsSync(join(web, "package.json"))) fail(`no web/package.json in ${REPO}; pass --dist DIR`);
    console.log(`building web/ (bun run build)…`);
    const r = Bun.spawnSync(["bun", "run", "build"], { cwd: web, stdout: "inherit", stderr: "inherit" });
    if (r.exitCode !== 0) fail(`build failed (exit ${r.exitCode})`);
    dist = join(web, "dist");
  }
  if (!existsSync(dist) || !(await stat(dist)).isDirectory()) fail(`dist dir ${dist} does not exist`);

  const files = await walk(dist);
  if (!files.some((f) => f.path === "index.html")) fail(`${dist} has no index.html`);

  let bundle: Record<string, unknown> = {};
  if (existsSync(join(dist, "bundle.json"))) {
    try {
      bundle = JSON.parse(readFileSync(join(dist, "bundle.json"), "utf8"));
    } catch {
      fail(`${dist}/bundle.json is not valid JSON`);
    }
  }

  // The version the bundle was stamped with at build time wins, so the
  // manifest and the bundle never disagree about what is running.
  const version =
    typeof bundle.version === "string" && VERSION_RE.test(bundle.version) ? bundle.version : generateVersion();
  const minShellBuild =
    o.minShell ?? (typeof bundle.minShellBuild === "number" && bundle.minShellBuild >= 1 ? bundle.minShellBuild : 1);
  const createdAt =
    typeof bundle.createdAt === "string" && Number.isFinite(Date.parse(bundle.createdAt))
      ? isoSeconds(new Date(bundle.createdAt))
      : isoSeconds();

  const entries: (FileEntry & { abs: string })[] = [];
  for (const f of files) {
    const bytes = await readFile(f.abs);
    entries.push({ path: f.path, sha256: sha256(bytes), size: bytes.length, abs: f.abs });
  }
  const manifest: Manifest = {
    schema: 1,
    version,
    createdAt,
    minShellBuild,
    applyImmediately: o.applyImmediately,
    notes: o.notes,
    entry: "index.html",
    files: entries.map(({ path, sha256, size }) => ({ path, sha256, size })),
  };
  const total = manifest.files.reduce((n, f) => n + f.size, 0);

  if (o.dryRun) {
    console.log(JSON.stringify(manifest, null, 2));
    console.log(`dry run: ${manifest.files.length} files, ${fmtBytes(total)}; nothing uploaded`);
    return;
  }

  console.log(`target: ${b.describe}`);
  const existing = await loadRelease(b, version);
  if (existing) {
    if (!sameFiles(existing.files, manifest.files))
      fail(`release ${version} already exists with different files; rebuild to get a new version`);
    if ((await currentVersion(b)) === version) {
      console.log(`${version} is already current; nothing to do`);
      return;
    }
    console.log(`release ${version} already exists with identical files; re-pointing current`);
    await b.commit(version, uniqueHashes(existing), null);
    console.log(`current → ${version}`);
    return;
  }

  const missing = new Set(await b.missingObjects(uniqueHashes(manifest)));
  const toUpload = new Map<string, string>();
  for (const e of entries) if (missing.has(e.sha256)) toUpload.set(e.sha256, e.abs);
  const uploadBytes = [...toUpload.keys()].reduce((n, h) => n + entries.find((e) => e.sha256 === h)!.size, 0);
  if (toUpload.size) {
    console.log(`uploading ${toUpload.size}/${manifest.files.length} objects (${fmtBytes(uploadBytes)})…`);
    await b.uploadObjects([...toUpload].map(([sha256, abs]) => ({ sha256, abs })));
  } else {
    console.log(`all ${manifest.files.length} objects already on the server`);
  }
  await b.commit(version, uniqueHashes(manifest), JSON.stringify(manifest, null, 2) + "\n");
  console.log(
    `published ${version} (${manifest.files.length} files, ${fmtBytes(total)}, minShellBuild ${minShellBuild}` +
      `${o.applyImmediately ? ", apply immediately" : ""}) — current → ${version}`,
  );
  console.log(`check the phone picked it up: bun scripts/publish.ts --status`);
}

async function rollback(b: Backend, version: string) {
  const m = await loadRelease(b, version);
  if (!m) fail(`release ${version} not found (see --list)`);
  const prev = await currentVersion(b);
  if (prev === version) {
    console.log(`${version} is already current`);
    return;
  }
  await b.commit(version, uniqueHashes(m!), null);
  console.log(`current: ${prev ?? "(none)"} → ${version}`);
}

async function listReleases(b: Backend): Promise<Manifest[]> {
  const ms = (await b.listReleaseTexts()).map(parseManifest).filter((m): m is Manifest => m !== null);
  return ms.sort((a, b) => (a.version < b.version ? 1 : a.version > b.version ? -1 : 0));
}

async function list(b: Backend, o: Opts) {
  const [releases, cur] = await Promise.all([listReleases(b), currentVersion(b)]);
  if (o.json) return console.log(JSON.stringify({ current: cur, releases }, null, 2));
  if (!releases.length) return console.log("no releases");
  for (const m of releases) {
    const size = m.files.reduce((n, f) => n + (f.size ?? 0), 0);
    console.log(
      `${m.version === cur ? "*" : " "} ${m.version.padEnd(32)} ${m.createdAt}  ${String(m.files.length).padStart(3)} files ${fmtBytes(size).padStart(9)}  min-shell ${m.minShellBuild}${m.applyImmediately ? "  apply-now" : ""}${m.notes ? `  "${m.notes}"` : ""}`,
    );
  }
}

type Report = {
  at?: string;
  receivedAt?: string;
  device?: unknown;
  shellBuild?: unknown;
  bundleVersion?: string;
  event?: string;
  message?: string;
};

function parseReports(lines: string[]): Report[] {
  return lines.flatMap((l) => {
    try {
      return [JSON.parse(l) as Report];
    } catch {
      return [];
    }
  });
}

function deviceName(d: unknown): string {
  if (typeof d === "string") return d;
  if (d && typeof d === "object") {
    const o = d as Record<string, unknown>;
    return String(o.name ?? o.model ?? o.id ?? JSON.stringify(d));
  }
  return "device";
}

function fmtReport(r: Report): string {
  const when = r.at ?? r.receivedAt ?? "?";
  const msg = r.message ? `  ${String(r.message).replace(/\s+/g, " ").slice(0, 140)}` : "";
  return `  ${when}  ${String(r.event ?? "?").padEnd(17)} ${String(r.bundleVersion ?? "?").padEnd(30)} ${deviceName(r.device)} (shell ${r.shellBuild ?? "?"})${msg}`;
}

async function reports(b: Backend, n: number, o: Opts) {
  const lines = await b.reportLines(n);
  if (o.json) return console.log(lines.join("\n"));
  if (!lines.length) return console.log("no device reports yet");
  console.log(`newest ${lines.length} report(s), oldest first:`);
  for (const r of parseReports(lines)) console.log(fmtReport(r));
}

async function status(b: Backend, o: Opts) {
  const cur = await currentVersion(b);
  const m = cur ? await loadRelease(b, cur) : null;
  const rs = parseReports(await b.reportLines(500));
  if (o.json) return console.log(JSON.stringify({ current: m, reports: rs.slice(-30).reverse() }, null, 2));

  console.log(`server: ${b.describe}`);
  if (!m) {
    console.log(cur ? `current.json points at ${cur}, but that release is missing!` : "no current release");
  } else {
    const size = m.files.reduce((n, f) => n + (f.size ?? 0), 0);
    console.log(`current release: ${m.version}  (created ${m.createdAt}, ${ago(m.createdAt)})`);
    console.log(
      `  ${m.files.length} files, ${fmtBytes(size)}, minShellBuild ${m.minShellBuild}, applyImmediately ${m.applyImmediately ? "yes" : "no"}${m.notes ? `\n  notes: ${m.notes}` : ""}`,
    );
  }

  // Latest boot per device.
  const devices = new Map<string, { boot?: Report; last: Report }>();
  for (const r of rs) {
    const key = deviceName(r.device);
    const d = devices.get(key) ?? { last: r };
    d.last = r;
    if (r.event === "booted") d.boot = r;
    devices.set(key, d);
  }
  if (!devices.size) {
    console.log("no device reports yet");
    return;
  }
  for (const [name, d] of devices) {
    if (d.boot) {
      const v = d.boot.bundleVersion ?? "?";
      const mark = cur && v === cur ? "✓ running current" : "✗ not running current yet";
      console.log(`${name} booted ${v} at ${d.boot.at ?? d.boot.receivedAt} (${ago(d.boot.at ?? d.boot.receivedAt)}), shell ${d.boot.shellBuild ?? "?"}  ${mark}`);
    } else {
      console.log(`${name}: no boot reported in the last ${rs.length} reports`);
    }
    if (d.last !== d.boot) console.log(`  last event: ${fmtReport(d.last).trim()}`);
  }
  console.log("recent reports (oldest first):");
  for (const r of rs.slice(-8)) console.log(fmtReport(r));
}

// ---------------------------------------------------------------------------

function onWhale(): boolean {
  try {
    return readFileSync("/etc/hostname", "utf8").trim() === "whale";
  } catch {
    return false;
  }
}

async function main(argv: string[]) {
  const o: Opts = { notes: "", applyImmediately: false, dryRun: false, json: false };
  let cmd: "publish" | "status" | "list" | "reports" | "rollback" = "publish";
  let target: string | undefined;
  let mode: "local" | "ssh" | undefined;
  let host = "whale";
  let n = 30;
  const need = (i: number, flag: string) => argv[i] ?? fail(`${flag} needs a value`);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    switch (a) {
      case "-h":
      case "--help":
        console.log(USAGE);
        return;
      case "--dist":
        o.dist = need(++i, a);
        break;
      case "--notes":
        o.notes = need(++i, a);
        break;
      case "--apply-immediately":
        o.applyImmediately = true;
        break;
      case "--min-shell": {
        const v = Number(need(++i, a));
        if (!Number.isInteger(v) || v < 1) fail("--min-shell must be a positive integer");
        o.minShell = v;
        break;
      }
      case "--dry-run":
        o.dryRun = true;
        break;
      case "--json":
        o.json = true;
        break;
      case "--status":
        cmd = "status";
        break;
      case "--list":
        cmd = "list";
        break;
      case "--reports":
        cmd = "reports";
        if (argv[i + 1] && /^\d+$/.test(argv[i + 1]!)) n = Number(argv[++i]);
        break;
      case "--rollback":
        cmd = "rollback";
        target = need(++i, a);
        break;
      case "--local":
        mode = "local";
        break;
      case "--ssh":
        mode = "ssh";
        if (argv[i + 1] && !argv[i + 1]!.startsWith("-")) host = argv[++i]!;
        break;
      default:
        fail(`unknown argument ${a}\n\n${USAGE}`);
    }
  }
  mode ??= process.env.EXO_PHONE_STATE_DIR || onWhale() ? "local" : "ssh";
  const b: Backend =
    mode === "local"
      ? new LocalBackend(process.env.EXO_PHONE_STATE_DIR || join(homedir(), ".local/share/exocortex-phone"))
      : new SshBackend(host);

  if (cmd === "publish") await publish(b, o);
  else if (cmd === "status") await status(b, o);
  else if (cmd === "list") await list(b, o);
  else if (cmd === "reports") await reports(b, n, o);
  else await rollback(b, target!);
}

try {
  await main(process.argv.slice(2));
} catch (err) {
  console.error(`publish: error: ${err instanceof Fail ? err.message : (err as Error)?.stack ?? err}`);
  process.exit(1);
}
