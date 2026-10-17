/** Daemon-wide bootstrap data: tool styles, providers/models, defaults, usage, connectivity. */
import { batch, computed, signal } from "@preact/signals";
import type {
  ConversationDefaultsSnapshot,
  Event,
  ExternalToolStyle,
  MacroEnvironment,
  ProviderId,
  ProviderInfo,
  ToolDisplayInfo,
  UsageData,
  TokenStatsSnapshot,
} from "../daemon/types";

export interface DaemonInfoSnapshot {
  tools: ToolDisplayInfo[];
  styles: ExternalToolStyle[];
  providers: ProviderInfo[];
  defaults: ConversationDefaultsSnapshot | null;
  images: boolean;
  macroEnvironment?: MacroEnvironment | null;
}

export class DaemonInfoStore {
  readonly tools = signal<ReadonlyMap<string, ToolDisplayInfo>>(new Map());
  readonly externalStyles = signal<readonly ExternalToolStyle[]>([]);
  readonly providers = signal<readonly ProviderInfo[]>([]);
  readonly defaults = signal<ConversationDefaultsSnapshot | null>(null);
  readonly imagesEnabled = signal(false);
  /** Daemon paths for macro expansion (PAR-208); null until advertised. */
  readonly macroEnvironment = signal<MacroEnvironment | null>(null);
  readonly usage = signal<Partial<Record<ProviderId, UsageData | null>>>({});
  readonly tokenStats = signal<TokenStatsSnapshot | null>(null);
  readonly connectivity = signal<{ online: boolean; offlineSince: number | null } | null>(null);
  readonly updateStatus = signal<string | null>(null);

  readonly modelLabels = computed(() => {
    const m = new Map<string, string>();
    for (const p of this.providers.value) for (const model of p.models) m.set(`${p.id}/${model.id}`, model.label);
    return m;
  });

  apply(e: Event): boolean {
    switch (e.type) {
      case "tools_available":
        batch(() => {
          this.tools.value = new Map(e.tools.map((t) => [t.name, t]));
          this.externalStyles.value = e.externalToolStyles ?? [];
          this.providers.value = e.providers;
          if (e.conversationDefaults) this.defaults.value = e.conversationDefaults;
          this.imagesEnabled.value = !!e.experimental?.images;
          if (e.macroEnvironment) this.macroEnvironment.value = e.macroEnvironment;
        });
        return true;
      case "conversation_defaults":
        this.defaults.value = { defaults: e.defaults, configured: e.configured };
        return true;
      case "usage_update":
        this.usage.value = { ...this.usage.value, [e.provider]: e.usage };
        return true;
      case "token_stats":
        this.tokenStats.value = e.stats;
        return true;
      case "connectivity_status":
        this.connectivity.value = { online: e.online, offlineSince: e.offlineSince };
        return true;
      case "pong":
        if (e.updateStatus) this.updateStatus.value = e.updateStatus;
        return true;
      default:
        return false;
    }
  }

  snapshot(): DaemonInfoSnapshot {
    return {
      tools: [...this.tools.value.values()],
      styles: [...this.externalStyles.value],
      providers: [...this.providers.value],
      defaults: this.defaults.value,
      images: this.imagesEnabled.value,
      macroEnvironment: this.macroEnvironment.value,
    };
  }

  hydrate(s: DaemonInfoSnapshot): void {
    if (this.providers.value.length) return;
    batch(() => {
      this.tools.value = new Map(s.tools.map((t) => [t.name, t]));
      this.externalStyles.value = s.styles;
      this.providers.value = s.providers;
      this.defaults.value = s.defaults;
      this.imagesEnabled.value = s.images;
      this.macroEnvironment.value = s.macroEnvironment ?? null;
    });
  }

  modelLabel(provider: string | undefined, model: string | undefined): string {
    if (!model) return "Daemon default";
    return this.modelLabels.value.get(`${provider}/${model}`) ?? formatModelName(model);
  }
}

/** Compact display name for a model id (Claude ids → "Opus 5.5", DeepSeek → "DeepSeek V4 Pro"). */
export function formatModelName(model: string): string {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(model);
  if (claude) return `${cap(claude[1]!)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  const ds = /^deepseek-(.+)$/.exec(model);
  if (ds) return `DeepSeek ${ds[1]!.split("-").map((p) => (/^v\d/.test(p) ? p.toUpperCase() : cap(p))).join(" ")}`;
  if (/^gpt-/.test(model)) return model.replace(/^gpt-/, "GPT-").replace(/-([a-z])/g, (_m, c: string) => ` ${c.toUpperCase()}`);
  return cap(model);
}

function cap(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}
