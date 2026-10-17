/** A small provider catalog for command/model tests. */
import type { ProviderInfo } from "../src/daemon/types";

export const PROVIDERS: ProviderInfo[] = [
  {
    id: "anthropic", label: "Anthropic", defaultModel: "claude-opus-5-5", allowsCustomModels: false, supportsFastMode: false,
    models: [
      { id: "claude-opus-5-5", label: "Opus 5.5", maxContext: 1_000_000, defaultEffort: "high", supportedEfforts: [{ effort: "low", description: "low" }, { effort: "high", description: "high" }, { effort: "max", description: "max" }] },
      { id: "claude-haiku-5-5", label: "Haiku 5.5", maxContext: 200_000, defaultEffort: "low", supportedEfforts: [{ effort: "low", description: "low" }, { effort: "medium", description: "medium" }] },
    ],
  },
  {
    id: "openai", label: "OpenAI", defaultModel: "gpt-6-sol", allowsCustomModels: true, supportsFastMode: true,
    models: [
      { id: "gpt-6-sol", label: "GPT-6 Sol", maxContext: 400_000, defaultEffort: "medium", supportsUltrafastMode: true, supportedEfforts: [{ effort: "low", description: "low" }, { effort: "medium", description: "medium" }, { effort: "xhigh", description: "xhigh" }] },
      { id: "gpt-6-luna", label: "GPT-6 Luna", maxContext: 400_000, defaultEffort: "medium", supportsFastMode: false, supportedEfforts: [{ effort: "medium", description: "medium" }] },
    ],
  },
];
