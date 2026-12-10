/** Daemon-wide bootstrap data: tool styles, providers/models, defaults, usage, connectivity. */
import { batch, computed, signal } from "@preact/signals";
import type {
  ConversationDefaultsSnapshot,
  Event,
  ExternalToolStyle,
  MacroEnvironment,
  ProviderInfo,
  ToolDisplayInfo,
  TokenStatsSnapshot,
} from "../daemon/types";
import { formatModelDisplayName } from "../daemon/protocol/model-display";

export interface DaemonInfoSnapshot {
  tools: ToolDisplayInfo[];
  styles: ExternalToolStyle[];
  providers: ProviderInfo[];
  defaults: ConversationDefaultsSnapshot | null;
  macroEnvironment?: MacroEnvironment | null;
}

export class DaemonInfoStore {
  readonly tools = signal<ReadonlyMap<string, ToolDisplayInfo>>(new Map());
  readonly externalStyles = signal<readonly ExternalToolStyle[]>([]);
  readonly providers = signal<readonly ProviderInfo[]>([]);
  /** Which providers are signed in (tools_available); null until the daemon says. */
  readonly authByProvider = signal<Readonly<Record<string, boolean>> | null>(null);
  readonly defaults = signal<ConversationDefaultsSnapshot | null>(null);
  /** Daemon paths for macro expansion (PAR-208); null until advertised. */
  readonly macroEnvironment = signal<MacroEnvironment | null>(null);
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
          if (e.authByProvider) this.authByProvider.value = e.authByProvider;
          if (e.conversationDefaults) this.defaults.value = e.conversationDefaults;
          if (e.macroEnvironment) this.macroEnvironment.value = e.macroEnvironment;
        });
        return true;
      case "conversation_defaults":
        this.defaults.value = { defaults: e.defaults, configured: e.configured };
        return true;
      case "usage_update":
        return true; // kept by Ops (state/ops/stores.ts UsageStore)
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
      this.macroEnvironment.value = s.macroEnvironment ?? null;
    });
  }

  modelLabel(provider: string | undefined, model: string | undefined): string {
    if (!model) return "Daemon default";
    return this.modelLabels.value.get(`${provider}/${model}`) ?? formatModelDisplayName(model);
  }
}
