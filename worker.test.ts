import fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginConfig } from "./config.js";
import { DEFAULT_HIERARCHICAL_MEMORY_CONFIG, createEmptyIndex } from "./types.js";

// Mock external dependencies
vi.mock("node:fs", () => ({
  default: {
    readFileSync: vi.fn(),
    readdirSync: vi.fn(() => []),
    statSync: vi.fn(() => ({ mtimeMs: 0, isFile: () => true })),
  },
  readFileSync: vi.fn(),
  readdirSync: vi.fn(() => []),
  statSync: vi.fn(() => ({ mtimeMs: 0, isFile: () => true })),
}));
vi.mock("./lock.js", () => ({
  acquireSummaryLock: vi.fn(),
}));
vi.mock("./storage.js", () => ({
  loadSummaryIndex: vi.fn(),
  saveSummaryIndex: vi.fn(),
  writeSummary: vi.fn(),
  generateNextSummaryId: vi.fn(() => "0001"),
  loadSummaryContents: vi.fn(async () => []),
}));
vi.mock("./config.js", () => ({
  resolveHierarchicalMemoryConfig: vi.fn(),
}));

// Mock SessionManager
vi.mock("@mariozechner/pi-coding-agent", () => ({
  SessionManager: {
    open: vi.fn(),
  },
}));

import { SessionManager } from "@mariozechner/pi-coding-agent";
import { resolveHierarchicalMemoryConfig } from "./config.js";
import { acquireSummaryLock } from "./lock.js";
import { loadSummaryIndex, saveSummaryIndex } from "./storage.js";
import { runHierarchicalMemoryWorker } from "./worker.js";

const TEST_PLUGIN_CONFIG: PluginConfig = { apiKey: "sk-test" };
const TEST_STATE_DIR = "/tmp/test-state";

/** Set up fs mocks so discoverSessionFiles finds a session JSONL */
function mockSessionFileDiscovery(sessionId = "sess-1") {
  vi.mocked(fs.readdirSync).mockReturnValue([
    { name: `${sessionId}.jsonl`, isFile: () => true } as unknown as ReturnType<
      typeof fs.readdirSync
    >[0],
  ]);
  vi.mocked(fs.statSync).mockReturnValue({ mtimeMs: 1000, isFile: () => true } as ReturnType<
    typeof fs.statSync
  >);
}

describe("runHierarchicalMemoryWorker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns skipped:lock_held when lock cannot be acquired", async () => {
    vi.mocked(resolveHierarchicalMemoryConfig).mockReturnValue({
      ...DEFAULT_HIERARCHICAL_MEMORY_CONFIG,
      enabled: true,
    });
    vi.mocked(acquireSummaryLock).mockResolvedValue(null);

    const result = await runHierarchicalMemoryWorker({
      agentId: "test",
      pluginConfig: TEST_PLUGIN_CONFIG,
      stateDir: TEST_STATE_DIR,
    });

    expect(result.success).toBe(true);
    expect(result.skipped).toBe("lock_held");
  });

  it("returns skipped:no_session when session store has no entry", async () => {
    vi.mocked(resolveHierarchicalMemoryConfig).mockReturnValue({
      ...DEFAULT_HIERARCHICAL_MEMORY_CONFIG,
      enabled: true,
    });
    vi.mocked(acquireSummaryLock).mockResolvedValue({ release: vi.fn() });
    vi.mocked(loadSummaryIndex).mockResolvedValue(createEmptyIndex("test"));
    // loadSessionStoreSimple reads the file — return empty store
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));

    const result = await runHierarchicalMemoryWorker({
      agentId: "test",
      pluginConfig: TEST_PLUGIN_CONFIG,
      stateDir: TEST_STATE_DIR,
    });

    expect(result.success).toBe(true);
    expect(result.skipped).toBe("no_session");
  });

  it("returns error when API key resolution fails", async () => {
    vi.mocked(resolveHierarchicalMemoryConfig).mockReturnValue({
      ...DEFAULT_HIERARCHICAL_MEMORY_CONFIG,
      enabled: true,
    });
    vi.mocked(acquireSummaryLock).mockResolvedValue({ release: vi.fn() });
    vi.mocked(loadSummaryIndex).mockResolvedValue(createEmptyIndex("test"));
    // Session store has an entry
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({ "agent:test:main": { sessionId: "sess-1" } }),
    );

    // Pass pluginConfig with empty apiKey so resolveSummarizationParams returns null
    const result = await runHierarchicalMemoryWorker({
      agentId: "test",
      pluginConfig: { apiKey: "" } as PluginConfig,
      stateDir: TEST_STATE_DIR,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("summarization parameters");
  });

  it("returns success with 0 chunks when session file is invalid", async () => {
    vi.mocked(resolveHierarchicalMemoryConfig).mockReturnValue({
      ...DEFAULT_HIERARCHICAL_MEMORY_CONFIG,
      enabled: true,
      pruningBoundaryTokens: 0,
    });
    vi.mocked(acquireSummaryLock).mockResolvedValue({ release: vi.fn() });
    vi.mocked(loadSummaryIndex).mockResolvedValue(createEmptyIndex("test"));
    mockSessionFileDiscovery("sess-1");
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        "agent:test:main": { sessionId: "sess-1", model: "anthropic/claude-sonnet" },
      }),
    );
    // SessionManager.open throws (file doesn't exist)
    vi.mocked(SessionManager.open).mockImplementation(() => {
      throw new Error("file not found");
    });

    const result = await runHierarchicalMemoryWorker({
      agentId: "test",
      pluginConfig: TEST_PLUGIN_CONFIG,
      stateDir: TEST_STATE_DIR,
    });

    expect(result.success).toBe(true);
    expect(result.chunksProcessed).toBe(0);
  });

  it("returns success with 0 chunks when session has no entries", async () => {
    vi.mocked(resolveHierarchicalMemoryConfig).mockReturnValue({
      ...DEFAULT_HIERARCHICAL_MEMORY_CONFIG,
      enabled: true,
    });
    vi.mocked(acquireSummaryLock).mockResolvedValue({ release: vi.fn() });
    vi.mocked(loadSummaryIndex).mockResolvedValue(createEmptyIndex("test"));
    mockSessionFileDiscovery("sess-1");
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        "agent:test:main": { sessionId: "sess-1", model: "anthropic/claude-sonnet" },
      }),
    );
    vi.mocked(SessionManager.open).mockReturnValue({
      getEntries: () => [],
      buildSessionContext: () => ({ messages: [] }),
    } as unknown as ReturnType<typeof SessionManager.open>);

    const result = await runHierarchicalMemoryWorker({
      agentId: "test",
      pluginConfig: TEST_PLUGIN_CONFIG,
      stateDir: TEST_STATE_DIR,
    });

    expect(result.success).toBe(true);
    expect(result.chunksProcessed).toBe(0);
  });

  it("releases lock even when worker throws", async () => {
    const releaseMock = vi.fn();
    vi.mocked(resolveHierarchicalMemoryConfig).mockReturnValue({
      ...DEFAULT_HIERARCHICAL_MEMORY_CONFIG,
      enabled: true,
    });
    vi.mocked(acquireSummaryLock).mockResolvedValue({ release: releaseMock });
    vi.mocked(loadSummaryIndex).mockRejectedValue(new Error("index corrupt"));

    const result = await runHierarchicalMemoryWorker({
      agentId: "test",
      pluginConfig: TEST_PLUGIN_CONFIG,
      stateDir: TEST_STATE_DIR,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("index corrupt");
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it("saves error state in index when worker fails", async () => {
    vi.mocked(resolveHierarchicalMemoryConfig).mockReturnValue({
      ...DEFAULT_HIERARCHICAL_MEMORY_CONFIG,
      enabled: true,
    });
    vi.mocked(acquireSummaryLock).mockResolvedValue({ release: vi.fn() });
    const emptyIndex = createEmptyIndex("test");
    vi.mocked(loadSummaryIndex).mockResolvedValue(emptyIndex);
    mockSessionFileDiscovery("sess-1");
    // Provide a valid session store entry
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        "agent:test:main": { sessionId: "sess-1", model: "anthropic/claude-sonnet" },
      }),
    );
    // SessionManager.open succeeds, but getEntries throws (unhandled in findEligibleChunks)
    vi.mocked(SessionManager.open).mockReturnValue({
      getEntries: () => {
        throw new Error("session store broken");
      },
    } as unknown as ReturnType<typeof SessionManager.open>);

    const result = await runHierarchicalMemoryWorker({
      agentId: "test",
      pluginConfig: TEST_PLUGIN_CONFIG,
      stateDir: TEST_STATE_DIR,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("session store broken");
    // saveSummaryIndex should have been called in the error handler
    expect(saveSummaryIndex).toHaveBeenCalled();
  });

  it("handles saveSummaryIndex failure in error handler gracefully", async () => {
    vi.mocked(resolveHierarchicalMemoryConfig).mockReturnValue({
      ...DEFAULT_HIERARCHICAL_MEMORY_CONFIG,
      enabled: true,
    });
    vi.mocked(acquireSummaryLock).mockResolvedValue({ release: vi.fn() });
    vi.mocked(loadSummaryIndex).mockResolvedValue(createEmptyIndex("test"));
    mockSessionFileDiscovery("sess-1");
    // Provide a valid session store entry
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        "agent:test:main": { sessionId: "sess-1", model: "anthropic/claude-sonnet" },
      }),
    );
    // SessionManager.open succeeds, but getEntries throws to trigger error path
    vi.mocked(SessionManager.open).mockReturnValue({
      getEntries: () => {
        throw new Error("original error");
      },
    } as unknown as ReturnType<typeof SessionManager.open>);
    // Make saveSummaryIndex also fail in the error handler
    vi.mocked(saveSummaryIndex).mockRejectedValue(new Error("save also failed"));

    const result = await runHierarchicalMemoryWorker({
      agentId: "test",
      pluginConfig: TEST_PLUGIN_CONFIG,
      stateDir: TEST_STATE_DIR,
    });

    // Should still return the original error, not crash
    expect(result.success).toBe(false);
    expect(result.error).toContain("original error");
  });
});
