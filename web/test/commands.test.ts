/** Prompt syntax, macros, fuzzy slash search, inline modifiers, queue targets, chrono (§10). */
import { describe, expect, test } from "bun:test";
import { parseInline, type InlineEnv } from "../src/commands/inline";
import { expandMacros, macroCatalog } from "../src/commands/macros";
import { matchQueueTarget, parseDurationMs, queueTargetItems } from "../src/commands/queuetargets";
import { applyShorthands, findSlashShorthands, searchSlash } from "../src/commands/slashsearch";
import { completionContext, highlightSpans, invocation, leadingSuggestions, resolveShorthands, suggestionsFor, unescapeLiteral, type SlashEnv } from "../src/commands/syntax";
import { modelArgs } from "../src/commands/args";
import { PROVIDERS } from "./providers";

const ENV_PATHS = { repoRoot: "/srv/exo", storageDir: "/srv/store", externalToolsDir: "/srv/tools", externalToolsTrashDir: "/srv/trash", pathStyle: "posix" as const, installedToolDirs: ["discord-cli", "gmail-cli"] };

function slashEnv(): SlashEnv {
  const commands = ["/help", "/model", "/default-model", "/effort", "/fast", "/ultrafast", "/new", "/rename", "/goal", "/queue", "/theme"];
  return {
    commandRoots: commands.map((name) => ({ name, desc: `${name} command` })),
    macros: macroCatalog(ENV_PATHS),
    commandArgs: (root) => (root === "/model" ? modelArgs(PROVIDERS, "/model")
      : root === "/goal" ? { "/goal": [{ name: "pause", desc: "" }, { name: "resume", desc: "" }] }
      : root === "/theme" ? { "/theme": [{ name: "whale", desc: "" }, { name: "cerberus", desc: "" }] } : {}),
    inlineArgs: (root) => (root === "/model" ? modelArgs(PROVIDERS, "/model")
      : root === "/effort" ? { "/effort": [{ name: "low", desc: "" }, { name: "high", desc: "" }] }
      : root === "/fast" || root === "/ultrafast" ? { [root]: [{ name: "on", desc: "" }, { name: "off", desc: "" }] } : {}),
    customModelProviders: new Set(["openai"]),
    queueTargetEnd: () => null,
  };
}

describe("macros (PAR-207/208)", () => {
  test("catalog is generated from the TUI and fills daemon paths", () => {
    const c = macroCatalog(ENV_PATHS);
    expect(c.items.map((i) => i.name)).toContain("/consider");
    expect(c.expansions["/commit exocortex"]).toContain("/srv/exo");
    expect(c.args["/tool uninstall"]!.map((a) => a.name)).toEqual(["discord", "gmail"]);
    expect(c.expansions["/tool uninstall gmail"]).toContain("/srv/tools/gmail-cli");
  });
  test("without an environment: placeholders and the resolve-on-daemon prefix", () => {
    const c = macroCatalog(null);
    expect(c.expansions["/html"]).toStartWith("Resolve the <daemon-...> path placeholders");
    expect(c.expansions["/html"]).toContain("<daemon-storage>/playground");
    expect(c.expansions["/go"]).toBe("Go ahead and implement that");
  });
  test("expansion: anywhere, longest nested prefix, trailing words kept, one pass, URLs untouched", () => {
    expect(expandMacros("/go", ENV_PATHS)).toBe("Go ahead and implement that");
    expect(expandMacros("ok /plan other now", ENV_PATHS)).toStartWith("ok Draft a plan for this as a prompt for another instance.");
    expect(expandMacros("ok /plan other now", ENV_PATHS)).toEndWith(" now");
    expect(expandMacros("a\n/fix\nb /go", ENV_PATHS)).toBe("a\nGo ahead and fix it\nb Go ahead and implement that");
    expect(expandMacros("see https://x.com/go and a/go", ENV_PATHS)).toBe("see https://x.com/go and a/go");
    expect(expandMacros("/unknownmacro stays", ENV_PATHS)).toBe("/unknownmacro stays");
    // Expansion text containing a slash word is not expanded again.
    expect(expandMacros("/todo", ENV_PATHS)).toBe("Make a <name>-todo.md for this with items - [ ] and finish it sequentially.");
  });
  test("absolute paths and file extensions cannot expand macro names, punctuation still can", () => {
    const paths = "see /go/bin /plan/other /commit/ /html.sh /tool.log /go.tar.gz";
    expect(expandMacros(paths, ENV_PATHS)).toBe(paths);
    expect(expandMacros("/go.", ENV_PATHS)).toBe("Go ahead and implement that.");
    expect(expandMacros("/go, then /fix!", ENV_PATHS)).toBe("Go ahead and implement that, then Go ahead and fix it!");
  });
  test("a long pasted paragraph after a macro only probes possible catalog prefixes", () => {
    const catalog = macroCatalog(ENV_PATHS);
    const original = catalog.expansions;
    const depth = Math.max(...Object.keys(original).map(k => k.split(" ").length));
    let probes = 0;
    catalog.expansions = new Proxy(original, {
      get(target, key) {
        probes++;
        return Reflect.get(target, key);
      },
    });
    try {
      const words = "notes ".repeat(500).trim();
      const input = `please /plan other ${words}\n/unknown ${words}`;
      expect(expandMacros(input, ENV_PATHS)).toBe(`please ${original["/plan other"]} ${words}\n/unknown ${words}`);
      expect(probes).toBeLessThanOrEqual(2 * depth);
    } finally {
      catalog.expansions = original;
    }
  });
  test("/tool uninstall <name> for a tool not in the catalog keeps the explicit request", () => {
    expect(expandMacros("/tool uninstall twitter now", ENV_PATHS)).toStartWith("Uninstall the twitter external tool on the connected daemon host.");
  });
});

describe("prompt syntax (PAR-199, 203, 204, 235)", () => {
  const macros = macroCatalog(null);
  test("// escape sends one literal slash", () => {
    expect(unescapeLiteral("//go now")).toBe("/go now");
    expect(unescapeLiteral("  //x")).toBe("  /x");
    expect(unescapeLiteral("/go")).toBeNull();
  });
  test("invocation: commands, not macros, not paths or //", () => {
    expect(invocation("/model a b", macros)).toEqual({ name: "/model", args: "a b" });
    expect(invocation("/nope x", macros)).toEqual({ name: "/nope", args: "x" });
    expect(invocation("/go", macros)).toBeNull();
    expect(invocation("/usr/bin/env", macros)).toBeNull();
    expect(invocation("/file.txt please", macros)).toBeNull();
    expect(invocation("//model", macros)).toBeNull();
    expect(invocation("hello /model", macros)).toBeNull();
  });
  test("completion context at a collapsed caret, through the current word", () => {
    expect(completionContext("/mo", 3)).toMatchObject({ start: 0, end: 3, query: "/mo", leading: true, kind: "slash" });
    expect(completionContext("/model anth", 11)).toMatchObject({ start: 0, query: "/model anth", leading: true });
    const mid = completionContext("please /co and more", 10)!;
    expect(mid).toMatchObject({ start: 7, end: 10, query: "/co", leading: false });
    // Mid-word caret extends the replaced range through the word (no duplicated suffix).
    expect(completionContext("/modxl", 4)).toMatchObject({ start: 0, end: 6, query: "/mod" });
    expect(completionContext("/mo", 1, 3)).toBeNull(); // selection
    expect(completionContext("https://x.com/go", 16)).toBeNull();
    expect(completionContext("//go", 4)).toBeNull();
    expect(completionContext("line one\n/go", 12)).toMatchObject({ start: 9, leading: false });
  });
  test("UTF-16 / emoji safe offsets", () => {
    const t = "🐋 /go";
    const c = completionContext(t, t.length)!;
    expect(t.slice(c.start, c.end)).toBe("/go");
  });
  test("completion after a long pasted token scans only the current word for paths", () => {
    const paste = "A".repeat(20_000) + "\u00a0";
    expect(completionContext(paste + "z")).toBeNull();
    expect(completionContext(paste + "~")).toMatchObject({ kind: "path", start: paste.length, query: "~" });
    expect(completionContext(paste + "~/file", paste.length + 3)).toMatchObject({ kind: "path", start: paste.length, end: paste.length + 6, query: "~/f" });
    expect(completionContext(paste + "/mo")).toMatchObject({ kind: "slash", start: paste.length, leading: false });
  });
  test("path tokens", () => {
    expect(completionContext("look at ~/", 10)).toMatchObject({ kind: "path", query: "~/", start: 8 });
    expect(completionContext("cat /etc/ho", 11)).toMatchObject({ kind: "path", query: "/etc/ho" });
    expect(completionContext("./src", 5)).toMatchObject({ kind: "path" });
    expect(completionContext("/etc", 4)).toMatchObject({ kind: "slash" });
  });
});

describe("slash search (PAR-198, 200, 201, 236)", () => {
  const env = slashEnv();
  test("leading: commands then macros; exact match stays selectable", () => {
    const all = leadingSuggestions(env, "/");
    expect(all[0]!.name).toBe("/help");
    expect(all.some((x) => x.name === "/consider")).toBe(true);
    expect(leadingSuggestions(env, "/model")[0]!.name).toBe("/model");
  });
  test("nested fuzzy: /model opus → full path, shallow first", () => {
    const r = leadingSuggestions(env, "/model opus");
    expect(r[0]!.insertText).toBe("/model anthropic claude-opus-5-5");
    const anchored = leadingSuggestions(env, "/model ");
    expect(anchored.map((x) => x.name)).toEqual(["anthropic", "openai"]);
    expect(anchored[0]!.insertText).toBe("/model anthropic");
  });
  test("mid-message: macros and inline modifiers only", () => {
    const c = completionContext("fix /mo", 7)!;
    const r = suggestionsFor(env, c);
    expect(r.map((x) => x.name)).toContain("/model");
    expect(r.map((x) => x.name)).not.toContain("/rename");
    const g = suggestionsFor(env, completionContext("fix /goa", 8)!);
    expect(g).toEqual([]);
  });
  test("submit resolves a single-line shorthand to its first suggestion; no-match input is left", () => {
    expect(resolveShorthands(env, "/mod opus")).toBe("/model anthropic claude-opus-5-5");
    expect(resolveShorthands(env, "/rename My chat")).toBe("/rename My chat");
    expect(resolveShorthands(env, "/goal fix the tests")).toBe("/goal fix the tests");
    expect(resolveShorthands(env, "/theme cer")).toBe("/theme cerberus");
  });
  test("inline modifier shorthand stops at prose", () => {
    expect(resolveShorthands(env, "please /model haiku fix this")).toBe("please /model anthropic claude-haiku-5-5 fix this");
    expect(resolveShorthands(env, "hi /effort hi there")).toBe("hi /effort high there");
  });
  test("raw search API", () => {
    const roots = [{ name: "/alpha", desc: "" }, { name: "/beta", desc: "" }];
    expect(searchSlash("/lph", roots, () => ({})).map((x) => x.name)).toEqual(["/alpha"]);
    const sh = findSlashShorthands("/bet", { prompt: (raw) => searchSlash(raw, roots, () => ({})), inlineRoots: new Set(), inlineArgs: () => ({}) });
    expect(applyShorthands("/bet", sh)).toBe("/beta");
  });
});

describe("highlighting (PAR-210)", () => {
  const env = slashEnv();
  test("a macro in a queue target is painted once, in its original place", () => {
    const text = "please /queue Review /go after";
    const target = { ...env, queueTargetEnd: () => text.indexOf(" after") };
    expect(highlightSpans(target, text).map(s => text.slice(s.start, s.end))).toEqual(["/queue Review /go"]);
    const model = "hey /model openai /go now";
    expect(highlightSpans(env, model).map(s => model.slice(s.start, s.end))).toEqual(["/model openai /go"]);
  });
  test("valid commands with args, macros anywhere, custom model ids", () => {
    const text = "/model anthropic claude-haiku-5-5 do it /go now";
    const spans = highlightSpans(env, text).map((s) => text.slice(s.start, s.end));
    expect(spans).toEqual(["/model anthropic claude-haiku-5-5", "/go"]);
    const custom = "/model openai my-custom please";
    expect(highlightSpans(env, custom).map((s) => custom.slice(s.start, s.end))).toEqual(["/model openai my-custom"]);
    expect(highlightSpans(env, "hello /rename x")).toEqual([]);
  });
});

describe("inline modifiers (PAR-209)", () => {
  const base: InlineEnv = {
    providers: PROVIDERS,
    generation: { provider: "anthropic", model: "claude-opus-5-5", effort: "max", fastMode: false },
    convId: "c1", streaming: false,
    queueTargets: { conversations: new Map(), folders: new Map() },
  };
  test("only standalone modifiers in a long paste affect highlighting and delivery", () => {
    const log = "please see https://offline.test/model and ./effort\n".repeat(4000);
    const raw = log + "done\u3000/effort\thi after";
    const env = slashEnv();
    expect(highlightSpans(env, raw)).toEqual([{ start: log.length + 5, end: raw.length - 6 }]);
    const resolved = resolveShorthands(env, raw);
    const parsed = parseInline(resolved, base);
    expect(parsed.efforts).toEqual(["high"]);
    expect(parsed.text === log + "done\u3000 after").toBe(true);
  });
  test("valid modifiers are stripped and applied in order on a simulated selection", () => {
    const r = parseInline("please /model anthropic claude-haiku-5-5 summarise /effort medium", base);
    expect(r.error).toBeUndefined();
    expect(r.text).toBe("please summarise");
    expect(r.selection).toEqual({ provider: "anthropic", model: "claude-haiku-5-5", effort: "medium", fastMode: false });
    expect(r.notices[0]).toBe("Model set to anthropic/claude-haiku-5-5 (effort low)");
  });
  test("one invalid modifier rejects the whole message", () => {
    const r = parseInline("a /model anthropic nope b /effort low", base);
    expect(r.error).toContain("Unknown model for provider anthropic");
    expect(r.text).toBe("a /model anthropic nope b /effort low");
    expect(parseInline("x /model anthropic claude-haiku-5-5", { ...base, streaming: true }).error).toContain("streaming");
    expect(parseInline("x /ultrafast", base).error).toBe("Ultrafast is not advertised for this model/account.");
  });
  test("an effort the model does not support is plain text; /fast on a provider without it too", () => {
    const r = parseInline("try /effort xhigh", base);
    expect(r.text).toBe("try /effort xhigh");
    expect(r.selection).toBeUndefined();
    expect(parseInline("go /fast", base).selection).toBeUndefined();
  });
  test("speed toggles and explicit on/off", () => {
    const oa = { ...base, generation: { provider: "openai" as const, model: "gpt-6-sol", effort: "low" as const, fastMode: false as const } };
    expect(parseInline("go /fast", oa).selection?.fastMode).toBe(true);
    expect(parseInline("go /ultrafast on", oa).selection?.fastMode).toBe("ultrafast");
    expect(parseInline("go /fast off", { ...oa, generation: { ...oa.generation, fastMode: true } }).selection?.fastMode).toBe(false);
    // Switching to a model without fast mode turns it off.
    const r = parseInline("x /model openai gpt-6-luna", { ...oa, generation: { ...oa.generation, fastMode: true } });
    expect(r.selection).toMatchObject({ model: "gpt-6-luna", fastMode: false, effort: "medium" });
  });
  test("standalone /model views are not modifiers", () => {
    expect(parseInline("/model", base).selection).toBeUndefined();
    expect(parseInline("/model anthropic", base).error).toBeUndefined();
  });
  test("/queue: global, delay, conversation target", () => {
    expect(parseInline("later /queue", base)).toMatchObject({ text: "later", queue: { type: "global" } });
    expect(parseInline("/queue 2h 30m ping me", base)).toMatchObject({ text: "ping me", queue: { type: "delay", delayMs: 9_000_000, label: "2h 30m" } });
    const conversations = new Map([["c9", { id: "c9", title: "Deploy notes", updatedAt: 5, createdAt: 1, folderId: null } as never]]);
    const r = parseInline("/queue deploy notes then summarise", { ...base, queueTargets: { conversations, folders: new Map() } });
    expect(r).toMatchObject({ text: "then summarise", queue: { type: "conversation", convId: "c9" } });
  });
});

describe("queue targets & durations", () => {
  test("durations", () => {
    expect(parseDurationMs("8h3m1s")).toBe(8 * 3600_000 + 3 * 60_000 + 1000);
    expect(parseDurationMs("5")).toBeNull();
    expect(parseDurationMs("soon")).toBeNull();
  });
  for (const [name, typed, prompt] of [["i\u0307i\u0307", "İİ", "x rest"], ["İstanbul", "i\u0307stanbul", "go"]] as const) {
    test(`matching ${typed} uses the original prompt offset after lowercasing`, () => {
      const conversations = new Map([["c9", { id: "c9", title: name } as never]]);
      const text = `/queue ${typed} ${prompt}`;
      const hit = matchQueueTarget({ conversations, folders: new Map() }, text, 6);
      expect(hit?.target).toMatchObject({ type: "conversation", convId: "c9" });
      expect(text.slice(hit!.end)).toBe(" " + prompt);
    });
  }
  test("target selection prefers the longest name then the most recent chat, and folder totals include descendants", () => {
    const conversations = new Map(["b", "z", "a", "c"].map((id, i) => [id, {
      id, title: i === 3 ? "Build" : "Build logs", updatedAt: [1, 2, 2, 3][i], createdAt: 1, folderId: i ? "f2" : "f1",
    } as never]));
    const folders = new Map([["f1", { id: "f1", name: "Build logs", parentId: null } as never], ["f2", { id: "f2", name: "jobs", parentId: "f1" } as never]]);
    const src = { conversations, folders };
    const match = (name: string) => matchQueueTarget(src, "/queue " + name + " go", 6)?.target;
    expect(match("build logs")).toMatchObject({ type: "conversation", convId: "a" });
    expect(match("build logs2")).toMatchObject({ type: "conversation", convId: "c" });
    expect(match("f1")).toMatchObject({ type: "folder", folderId: "f1" });
    expect(match("z")).toMatchObject({ type: "conversation", convId: "z" });
    expect(match("📁 Build logs/jobs")).toMatchObject({ type: "folder", folderId: "f2" });
    expect(queueTargetItems(src).slice(-2)).toMatchObject([
      { name: "📁 Build logs", desc: "4 conversations" },
      { name: "📁 Build logs/jobs", desc: "3 conversations" },
    ]);
  });
  test("picking a shadowed queue target waits for that exact chat or folder", () => {
    const conversations = new Map(["Build", "BUILD", "5m break", "Other", "📁 jobs"].map((title, i) => [
      `chat-${i}`, { id: `chat-${i}`, title, updatedAt: i, createdAt: i } as never,
    ]));
    const folders = new Map([["f1", { id: "f1", name: "jobs", parentId: null } as never]]);
    const src = { conversations, folders };
    const rows = searchSlash("/queue ", [], () => ({ "/queue": queueTargetItems(src) }));
    const picked = rows.map(row => {
      const text = row.insertText + " check";
      const hit = matchQueueTarget(src, text, 6);
      expect(text.slice(hit!.end)).toBe(" check");
      return hit!.target;
    });
    expect(picked).toMatchObject([
      { convId: "chat-4" }, { convId: "chat-3" }, { convId: "chat-2" },
      { convId: "chat-1" }, { convId: "chat-0" }, { folderId: "f1" },
    ]);
    expect(rows[1]!.insertText).toBe("/queue Other");
  });
  test("folder targets with the folder icon and paths", () => {
    const folders = new Map([["f1", { id: "f1", name: "work", parentId: null } as never], ["f2", { id: "f2", name: "infra", parentId: "f1" } as never]]);
    const m = matchQueueTarget({ conversations: new Map(), folders }, "/queue 📁 work/infra deploy", 6);
    expect(m?.target).toMatchObject({ type: "folder", folderId: "f2", label: "work/infra" });
  });
});

describe("command registry", () => {
  test("a feature module replaces a fallback built-in and inherits its completion metadata", async () => {
    const { registerCommand, getCommand } = await import("../src/commands/registry");
    registerCommand({ name: "zz-test", description: "built-in", usage: "/zz-test [a|b]", choices: [{ name: "a", desc: "" }], rank: 5, run() {} }, { fallback: true });
    registerCommand({ name: "zz-test", description: "built-in again", run() {} }, { fallback: true });
    expect(getCommand("zz-test")!.description).toBe("built-in");
    registerCommand({ name: "zz-test", description: "feature", run() {} });
    expect(getCommand("zz-test")).toMatchObject({ description: "feature", usage: "/zz-test [a|b]", rank: 5 });
    expect(getCommand("zz-test")!.choices).toEqual([{ name: "a", desc: "" }]);
  });
});
