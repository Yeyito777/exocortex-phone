/**
 * Macros (PAR-207/208): client-side text shortcuts from the TUI catalog
 * (macros.generated.ts). Daemon paths come from
 * `tools_available.macroEnvironment`; without it the TUI's `<daemon-…>`
 * placeholders and resolve-on-daemon prefix are used. Expansion is one
 * right-to-left pass, longest nested prefix wins, trailing words are kept.
 */
import type { MacroEnvironment } from "../daemon/types";
import { MACRO_TEMPLATE } from "./macros.generated";

export interface CompletionItem {
  name: string;
  desc: string;
  /** Replacement text when it differs from `name`. */
  insertText?: string;
  /** Extra strings that match this item during search. */
  aliases?: string[];
}

export interface MacroCatalog {
  items: CompletionItem[];
  /** Argument lists keyed by "/name" or "/name arg …". */
  args: Record<string, CompletionItem[]>;
  expansions: Record<string, string>;
}

const PLACEHOLDERS: Record<string, string> = {
  repoRoot: "<daemon-repo>",
  storageDir: "<daemon-storage>",
  externalToolsDir: "<daemon-external-tools>",
  externalToolsTrashDir: "<daemon-tools-trash>",
};

const RESOLVE_PREFIX = "Resolve the <daemon-...> path placeholders on the connected daemon host before acting; they are not literal paths. Locate its Exocortex checkout, configured storage, external tools and tool trash directories there, asking if necessary. Never substitute paths from the local TUI host. ";

const TOOL_DIR = "{{toolDir}}";
const UNINSTALL_KEY = `/tool uninstall ${TOOL_DIR}`;

function fill(text: string, env: MacroEnvironment | null, toolDir?: string): string {
  let out = text.replace(/\{\{(repoRoot|storageDir|externalToolsDir|externalToolsTrashDir)\}\}/g, (_m, k: string) =>
    env ? String(env[k as keyof MacroEnvironment]) : PLACEHOLDERS[k]!);
  if (toolDir !== undefined) out = out.split(TOOL_DIR).join(toolDir);
  return out;
}

const shortName = (dir: string) => dir.replace(/-cli$/, "");

let cache: { env: MacroEnvironment | null; catalog: MacroCatalog } | null = null;

/** The macro catalog for a daemon's environment (memoised on the env object). */
export function macroCatalog(env: MacroEnvironment | null | undefined): MacroCatalog {
  const e = env ?? null;
  if (cache && cache.env === e) return cache.catalog;
  const expansions: Record<string, string> = {};
  for (const [key, text] of Object.entries(MACRO_TEMPLATE.expansions)) {
    if (key === UNINSTALL_KEY) continue;
    const filled = fill(text, e);
    expansions[key] = !e && filled.includes("<daemon-") ? RESOLVE_PREFIX + filled : filled;
  }
  const args: Record<string, CompletionItem[]> = {};
  for (const [key, list] of Object.entries(MACRO_TEMPLATE.args)) {
    if (key === "/tool uninstall") continue;
    args[key] = list.map((a) => ({ name: a.name, desc: fill(a.desc, e) }));
  }
  // Uninstall choices come from the daemon's installed tools, never the phone.
  const template = MACRO_TEMPLATE.expansions[UNINSTALL_KEY];
  const dirs = [...(e?.installedToolDirs ?? [])].sort((a, b) => shortName(a).localeCompare(shortName(b)));
  args["/tool uninstall"] = dirs.map((dir) => ({ name: shortName(dir), desc: dir }));
  if (template) for (const dir of dirs) expansions[`/tool uninstall ${shortName(dir)}`] = fill(template, e, dir);
  const catalog: MacroCatalog = { items: MACRO_TEMPLATE.items.map((i) => ({ ...i, desc: fill(i.desc, e) })), args, expansions };
  cache = { env: e, catalog };
  return catalog;
}

export function isMacroName(name: string): boolean {
  return MACRO_TEMPLATE.items.some((i) => i.name === name);
}

const MACRO_RE = /(?<=^|\s)(\/[\w-]+(?:[ \t]+[\w-]+)*)/gm;

/** Expand macros anywhere in `text` (TUI `expandMacros`). URLs and paths are untouched. */
export function expandMacros(text: string, env: MacroEnvironment | null | undefined): string {
  if (!text.includes("/")) return text;
  const { expansions } = macroCatalog(env);
  return text.replace(MACRO_RE, (full) => {
    const words = full.split(/[ \t]+/);
    if (words[0] === "/tool" && words[1] === "uninstall" && words[2] && !expansions[words.slice(0, 3).join(" ")]) {
      const expansion = `Uninstall the ${words[2]} external tool on the connected daemon host. Locate its exact installed directory under that daemon's external-tools directory; verify the tool identity rather than guessing its path. Move it into that daemon's external-tools trash directory (create it if needed and use a timestamp suffix to avoid overwriting). Do not delete it outright. Check its README for extra cleanup steps and walk me through them if needed.`;
      const rest = words.slice(3).join(" ");
      return rest ? `${expansion} ${rest}` : expansion;
    }
    for (let len = words.length; len >= 1; len--) {
      const exp = expansions[words.slice(0, len).join(" ")];
      if (exp !== undefined) {
        const rest = words.slice(len).join(" ");
        return rest ? `${exp} ${rest}` : exp;
      }
    }
    return full;
  });
}
