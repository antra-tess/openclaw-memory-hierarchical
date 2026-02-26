/**
 * Configuration resolution for hierarchical memory plugin.
 */

import { DEFAULT_HIERARCHICAL_MEMORY_CONFIG, DEFAULT_INJECTION_BUDGET, type HierarchicalMemoryConfig, type InjectionBudget } from "./types.js";

/** Plugin-specific configuration (from openclaw.plugin.json schema) */
export type PluginConfig = {
  /** API key for the summarization model. Falls back to ANTHROPIC_API_KEY env var if not set. */
  apiKey?: string;
  workerInterval?: string;
  chunkTokens?: number;
  summaryTargetTokens?: number;
  mergeThreshold?: number;
  pruningBoundaryTokens?: number;
  model?: string;
  maxLevels?: number;
  injectionBudget?: Partial<InjectionBudget>;
};

/** Parse duration string to milliseconds (e.g., "5m" → 300000) */
function parseDurationMs(raw: string, opts?: { defaultUnit?: string }): number {
  const trimmed = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!trimmed) {
    throw new Error("invalid duration (empty)");
  }

  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(trimmed);
  if (!m) {
    throw new Error(`invalid duration: ${raw}`);
  }

  const value = Number(m[1]);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`invalid duration: ${raw}`);
  }

  const unit = (m[2] ?? opts?.defaultUnit ?? "ms") as "ms" | "s" | "m" | "h" | "d";
  const multiplier =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000;
  const ms = Math.round(value * multiplier);
  if (!Number.isFinite(ms)) {
    throw new Error(`invalid duration: ${raw}`);
  }
  return ms;
}

/** Parse workerInterval string or fall back to default */
function resolveWorkerIntervalMs(raw: { workerInterval?: string }): number {
  if (raw.workerInterval) {
    try {
      return parseDurationMs(raw.workerInterval, { defaultUnit: "m" });
    } catch {
      // Fall through to default
    }
  }
  return DEFAULT_HIERARCHICAL_MEMORY_CONFIG.workerIntervalMs;
}

/** Resolve the API key: explicit config > ANTHROPIC_API_KEY > provider-specific env vars */
function resolveApiKey(explicit?: string): string | undefined {
  if (explicit) {
    return explicit;
  }
  // Fall back to common provider env vars
  return (
    process.env.ANTHROPIC_API_KEY ??
    process.env.OPENAI_API_KEY ??
    undefined
  );
}

/** Parse and validate plugin config */
export function parsePluginConfig(raw: unknown): PluginConfig {
  if (!raw || typeof raw !== "object") {
    // Allow empty config — API key can come from env
    return { apiKey: resolveApiKey() };
  }
  const cfg = raw as Record<string, unknown>;
  const apiKey = typeof cfg.apiKey === "string" ? cfg.apiKey : undefined;

  let injectionBudget: Partial<InjectionBudget> | undefined;
  if (cfg.injectionBudget && typeof cfg.injectionBudget === "object") {
    const ib = cfg.injectionBudget as Record<string, unknown>;
    injectionBudget = {
      ...(typeof ib.L3 === "number" ? { L3: ib.L3 } : {}),
      ...(typeof ib.L2 === "number" ? { L2: ib.L2 } : {}),
      ...(typeof ib.L1 === "number" ? { L1: ib.L1 } : {}),
      ...(typeof ib.tail === "number" ? { tail: ib.tail } : {}),
    };
  }

  return {
    apiKey: resolveApiKey(apiKey),
    workerInterval: typeof cfg.workerInterval === "string" ? cfg.workerInterval : undefined,
    chunkTokens: typeof cfg.chunkTokens === "number" ? cfg.chunkTokens : undefined,
    summaryTargetTokens:
      typeof cfg.summaryTargetTokens === "number" ? cfg.summaryTargetTokens : undefined,
    mergeThreshold: typeof cfg.mergeThreshold === "number" ? cfg.mergeThreshold : undefined,
    pruningBoundaryTokens:
      typeof cfg.pruningBoundaryTokens === "number" ? cfg.pruningBoundaryTokens : undefined,
    model: typeof cfg.model === "string" ? cfg.model : undefined,
    maxLevels: typeof cfg.maxLevels === "number" ? cfg.maxLevels : undefined,
    injectionBudget,
  };
}

/** Resolve hierarchical memory config from plugin config */
export function resolveHierarchicalMemoryConfig(
  pluginConfig?: PluginConfig,
): HierarchicalMemoryConfig {
  if (!pluginConfig) {
    return { ...DEFAULT_HIERARCHICAL_MEMORY_CONFIG, enabled: true };
  }

  return {
    enabled: true, // If plugin is loaded, it's enabled
    workerIntervalMs: resolveWorkerIntervalMs(pluginConfig),
    chunkTokens: pluginConfig.chunkTokens ?? DEFAULT_HIERARCHICAL_MEMORY_CONFIG.chunkTokens,
    summaryTargetTokens:
      pluginConfig.summaryTargetTokens ?? DEFAULT_HIERARCHICAL_MEMORY_CONFIG.summaryTargetTokens,
    mergeThreshold:
      pluginConfig.mergeThreshold ?? DEFAULT_HIERARCHICAL_MEMORY_CONFIG.mergeThreshold,
    pruningBoundaryTokens:
      pluginConfig.pruningBoundaryTokens ??
      DEFAULT_HIERARCHICAL_MEMORY_CONFIG.pruningBoundaryTokens,
    model: pluginConfig.model,
    maxLevels: pluginConfig.maxLevels ?? DEFAULT_HIERARCHICAL_MEMORY_CONFIG.maxLevels,
    injectionBudget: {
      ...DEFAULT_INJECTION_BUDGET,
      ...pluginConfig.injectionBudget,
    },
  };
}
