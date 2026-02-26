import { describe, expect, it } from "vitest";
import { parsePluginConfig, resolveHierarchicalMemoryConfig } from "./config.js";
import { DEFAULT_HIERARCHICAL_MEMORY_CONFIG } from "./types.js";

describe("parsePluginConfig", () => {
  it("returns config with env fallback when config is undefined", () => {
    const result = parsePluginConfig(undefined);
    // apiKey may be set from env or undefined
    expect(result).toBeDefined();
  });

  it("returns config with env fallback when apiKey is missing", () => {
    const result = parsePluginConfig({});
    // apiKey may be set from env or undefined
    expect(result).toBeDefined();
  });

  it("parses minimal config with just apiKey", () => {
    const result = parsePluginConfig({ apiKey: "sk-test" });
    expect(result.apiKey).toBe("sk-test");
    expect(result.workerInterval).toBeUndefined();
    expect(result.chunkTokens).toBeUndefined();
  });

  it("parses full config", () => {
    const result = parsePluginConfig({
      apiKey: "sk-test",
      workerInterval: "10m",
      chunkTokens: 3000,
      summaryTargetTokens: 500,
      mergeThreshold: 4,
      pruningBoundaryTokens: 20000,
      model: "openai/gpt-4o",
      maxLevels: 2,
    });
    expect(result.apiKey).toBe("sk-test");
    expect(result.workerInterval).toBe("10m");
    expect(result.chunkTokens).toBe(3000);
    expect(result.model).toBe("openai/gpt-4o");
  });
});

describe("resolveHierarchicalMemoryConfig", () => {
  it("returns defaults with enabled=true when config is undefined", () => {
    const result = resolveHierarchicalMemoryConfig(undefined);
    expect(result.enabled).toBe(true);
    expect(result.workerIntervalMs).toBe(DEFAULT_HIERARCHICAL_MEMORY_CONFIG.workerIntervalMs);
  });

  it("resolves workerInterval string '10m' to 600000ms", () => {
    const result = resolveHierarchicalMemoryConfig({ apiKey: "sk-test", workerInterval: "10m" });
    expect(result.workerIntervalMs).toBe(600_000);
  });

  it("resolves workerInterval '30s' to 30000ms", () => {
    const result = resolveHierarchicalMemoryConfig({ apiKey: "sk-test", workerInterval: "30s" });
    expect(result.workerIntervalMs).toBe(30_000);
  });

  it("falls back to default when workerInterval is invalid", () => {
    const result = resolveHierarchicalMemoryConfig({
      apiKey: "sk-test",
      workerInterval: "garbage",
    });
    expect(result.workerIntervalMs).toBe(DEFAULT_HIERARCHICAL_MEMORY_CONFIG.workerIntervalMs);
  });

  it("preserves partial overrides, filling gaps with defaults", () => {
    const result = resolveHierarchicalMemoryConfig({
      apiKey: "sk-test",
      chunkTokens: 3000,
    });
    expect(result.chunkTokens).toBe(3000);
    expect(result.mergeThreshold).toBe(DEFAULT_HIERARCHICAL_MEMORY_CONFIG.mergeThreshold);
    expect(result.summaryTargetTokens).toBe(
      DEFAULT_HIERARCHICAL_MEMORY_CONFIG.summaryTargetTokens,
    );
  });

  it("passes through model when specified", () => {
    const result = resolveHierarchicalMemoryConfig({
      apiKey: "sk-test",
      model: "openai/gpt-4o",
    });
    expect(result.model).toBe("openai/gpt-4o");
  });

  it("leaves model undefined when not specified", () => {
    const result = resolveHierarchicalMemoryConfig({ apiKey: "sk-test" });
    expect(result.model).toBeUndefined();
  });
});
