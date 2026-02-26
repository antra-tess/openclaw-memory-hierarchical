import { describe, expect, it, vi } from "vitest";

// Mock storage module
vi.mock("./storage.js", () => ({
  hasSummaries: vi.fn(),
  loadSummaryIndex: vi.fn(),
  readSummary: vi.fn(),
}));

import { getLastSummarizedEntryId, getMemoryStats, loadMemoryContext, loadSummariesWithBudget } from "./context.js";
import { hasSummaries, loadSummaryIndex, readSummary } from "./storage.js";
import { createEmptyIndex, type InjectionBudget, type SummaryEntry } from "./types.js";

function makeEntry(
  level: "L1" | "L2" | "L3",
  id: string,
  merged: string | null = null,
): SummaryEntry {
  return {
    id,
    level,
    createdAt: Date.now() - 60000,
    tokenEstimate: 100,
    sourceLevel: level === "L1" ? "L0" : level === "L2" ? "L1" : "L2",
    sourceIds: [],
    mergedInto: merged,
  };
}

/** Helper: set up readSummary mock to return content based on level+id */
function mockReadSummary(contentMap: Record<string, string>) {
  vi.mocked(readSummary).mockImplementation(async (level, id) => {
    const key = `${level}/${id}`;
    if (key in contentMap) {
      return { metadata: {}, content: contentMap[key] };
    }
    return null;
  });
}

const SMALL_BUDGET: InjectionBudget = { L3: 30_000, L2: 30_000, L1: 30_000, tail: 50_000 };

describe("loadSummariesWithBudget", () => {
  it("loads summaries oldest-first within budget", async () => {
    const entries = [makeEntry("L1", "0001"), makeEntry("L1", "0002"), makeEntry("L1", "0003")];
    // Each ~100 tokens (400 chars)
    mockReadSummary({
      "L1/0001": "a".repeat(400),
      "L1/0002": "b".repeat(400),
      "L1/0003": "c".repeat(400),
    });

    const result = await loadSummariesWithBudget(entries, 250, "agent");
    // Budget 250 tokens: first entry is 100 tokens (fits), second would push to 200 (fits), third to 300 (over)
    expect(result.contents).toHaveLength(2);
    expect(result.tokensUsed).toBe(200);
  });

  it("always includes at least one summary even if it exceeds budget", async () => {
    const entries = [makeEntry("L1", "0001")];
    mockReadSummary({ "L1/0001": "x".repeat(2000) }); // 500 tokens

    const result = await loadSummariesWithBudget(entries, 100, "agent");
    expect(result.contents).toHaveLength(1);
    expect(result.tokensUsed).toBe(500);
  });

  it("returns empty when no entries", async () => {
    const result = await loadSummariesWithBudget([], 30_000, "agent");
    expect(result.contents).toHaveLength(0);
    expect(result.tokensUsed).toBe(0);
  });

  it("skips entries where readSummary returns null", async () => {
    const entries = [makeEntry("L1", "0001"), makeEntry("L1", "0002")];
    mockReadSummary({ "L1/0002": "b".repeat(400) }); // 0001 missing

    const result = await loadSummariesWithBudget(entries, 30_000, "agent");
    expect(result.contents).toHaveLength(1);
    expect(result.contents[0]).toBe("b".repeat(400));
  });
});

describe("loadMemoryContext", () => {
  it("returns null when hasSummaries returns false", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(false);
    expect(await loadMemoryContext("agent")).toBeNull();
  });

  it("returns null when all summary files are empty/missing", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(true);
    const index = createEmptyIndex("agent");
    index.levels.L1.push(makeEntry("L1", "0001"));
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    vi.mocked(readSummary).mockResolvedValue(null);

    expect(await loadMemoryContext("agent")).toBeNull();
  });

  it("formats memory section with only L1 summaries", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(true);
    const index = createEmptyIndex("agent");
    index.levels.L1.push(makeEntry("L1", "0001"));
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    mockReadSummary({ "L1/0001": "I helped with TypeScript." });

    const result = await loadMemoryContext("agent");
    expect(result).not.toBeNull();
    expect(result!.memorySection).toContain("### Recent memory");
    expect(result!.memorySection).toContain("I helped with TypeScript.");
    expect(result!.memorySection).not.toContain("### Long-term memory");
    expect(result!.memorySection).not.toContain("### Earlier context");
    expect(result!.counts).toEqual({ L1: 1, L2: 0, L3: 0 });
  });

  it("formats memory section with only L3 summaries", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(true);
    const index = createEmptyIndex("agent");
    index.levels.L3.push(makeEntry("L3", "0001"));
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    mockReadSummary({ "L3/0001": "Long relationship with the user." });

    const result = await loadMemoryContext("agent");
    expect(result).not.toBeNull();
    expect(result!.memorySection).toContain("### Long-term memory");
    expect(result!.memorySection).not.toContain("### Recent memory");
  });

  it("formats memory section with all three levels", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(true);
    const index = createEmptyIndex("agent");
    index.levels.L1.push(makeEntry("L1", "0001"));
    index.levels.L2.push(makeEntry("L2", "0001"));
    index.levels.L3.push(makeEntry("L3", "0001"));
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    mockReadSummary({
      "L1/0001": "Summary at L1",
      "L2/0001": "Summary at L2",
      "L3/0001": "Summary at L3",
    });

    const result = await loadMemoryContext("agent");
    expect(result).not.toBeNull();
    expect(result!.memorySection).toContain("### Long-term memory");
    expect(result!.memorySection).toContain("### Earlier context");
    expect(result!.memorySection).toContain("### Recent memory");
    expect(result!.counts).toEqual({ L1: 1, L2: 1, L3: 1 });
  });

  it("includes merged summaries (not just active)", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(true);
    const index = createEmptyIndex("agent");
    index.levels.L1.push(makeEntry("L1", "0001", "0001")); // merged
    index.levels.L1.push(makeEntry("L1", "0002", "0001")); // merged
    index.levels.L1.push(makeEntry("L1", "0003")); // active
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    mockReadSummary({
      "L1/0001": "First memory",
      "L1/0002": "Second memory",
      "L1/0003": "Third memory",
    });

    const result = await loadMemoryContext("agent");
    expect(result!.counts.L1).toBe(3); // all three included
    expect(result!.memorySection).toContain("First memory");
    expect(result!.memorySection).toContain("Second memory");
    expect(result!.memorySection).toContain("Third memory");
  });

  it("respects per-layer budget limits", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(true);
    const index = createEmptyIndex("agent");
    // 3 L1s, each ~250 tokens. Budget of 500 should fit only 2.
    index.levels.L1.push(makeEntry("L1", "0001"));
    index.levels.L1.push(makeEntry("L1", "0002"));
    index.levels.L1.push(makeEntry("L1", "0003"));
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    mockReadSummary({
      "L1/0001": "a".repeat(1000), // 250 tokens
      "L1/0002": "b".repeat(1000), // 250 tokens
      "L1/0003": "c".repeat(1000), // 250 tokens
    });

    const budget: InjectionBudget = { L3: 0, L2: 0, L1: 500, tail: 0 };
    const result = await loadMemoryContext("agent", budget);
    expect(result!.counts.L1).toBe(2);
  });

  it("carries over unused L3 budget to L2", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(true);
    const index = createEmptyIndex("agent");
    // No L3s — full L3 budget carries to L2
    // 3 L2s at 250 tokens each; L2 budget alone = 300, but with 500 carryover from L3 = 800 total
    index.levels.L2.push(makeEntry("L2", "0001"));
    index.levels.L2.push(makeEntry("L2", "0002"));
    index.levels.L2.push(makeEntry("L2", "0003"));
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    mockReadSummary({
      "L2/0001": "a".repeat(1000), // 250 tokens
      "L2/0002": "b".repeat(1000), // 250 tokens
      "L2/0003": "c".repeat(1000), // 250 tokens
    });

    // L3 budget = 500 (unused), L2 budget = 300 → effective L2 budget = 800
    const budget: InjectionBudget = { L3: 500, L2: 300, L1: 0, tail: 0 };
    const result = await loadMemoryContext("agent", budget);
    expect(result!.counts.L2).toBe(3); // all fit within 800
  });

  it("cascades carryover through all layers", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(true);
    const index = createEmptyIndex("agent");
    // No L3 or L2 — budget cascades to L1
    // 4 L1s at 250 tokens each (1000 total). L1 budget = 100, but L3(500) + L2(500) carry over = 1100 total
    for (let i = 1; i <= 4; i++) {
      index.levels.L1.push(makeEntry("L1", String(i).padStart(4, "0")));
    }
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    mockReadSummary({
      "L1/0001": "a".repeat(1000),
      "L1/0002": "b".repeat(1000),
      "L1/0003": "c".repeat(1000),
      "L1/0004": "d".repeat(1000),
    });

    const budget: InjectionBudget = { L3: 500, L2: 500, L1: 100, tail: 0 };
    const result = await loadMemoryContext("agent", budget);
    expect(result!.counts.L1).toBe(4); // all 4 fit in 1100 effective budget
  });

  it("orders summaries oldest-first (by ID)", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(true);
    const index = createEmptyIndex("agent");
    // Add in reverse order — should still appear oldest first
    index.levels.L1.push(makeEntry("L1", "0003"));
    index.levels.L1.push(makeEntry("L1", "0001"));
    index.levels.L1.push(makeEntry("L1", "0002"));
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    mockReadSummary({
      "L1/0001": "FIRST",
      "L1/0002": "SECOND",
      "L1/0003": "THIRD",
    });

    const result = await loadMemoryContext("agent");
    const section = result!.memorySection;
    expect(section.indexOf("FIRST")).toBeLessThan(section.indexOf("SECOND"));
    expect(section.indexOf("SECOND")).toBeLessThan(section.indexOf("THIRD"));
  });

  it("calculates token estimate from section length", async () => {
    vi.mocked(hasSummaries).mockResolvedValue(true);
    const index = createEmptyIndex("agent");
    index.levels.L1.push(makeEntry("L1", "0001"));
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    mockReadSummary({ "L1/0001": "a".repeat(400) });

    const result = await loadMemoryContext("agent");
    expect(result).not.toBeNull();
    expect(result!.tokenEstimate).toBe(Math.ceil(result!.memorySection.length / 4));
  });
});

describe("getLastSummarizedEntryId", () => {
  it("returns null when index has no lastSummarizedEntryId", async () => {
    vi.mocked(loadSummaryIndex).mockResolvedValue(createEmptyIndex("agent"));
    expect(await getLastSummarizedEntryId("agent")).toBeNull();
  });

  it("returns the ID when set", async () => {
    const index = createEmptyIndex("agent");
    index.lastSummarizedEntryId = "entry-42";
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);
    expect(await getLastSummarizedEntryId("agent")).toBe("entry-42");
  });

  it("returns null when loadSummaryIndex throws", async () => {
    vi.mocked(loadSummaryIndex).mockRejectedValue(new Error("corrupt"));
    expect(await getLastSummarizedEntryId("agent")).toBeNull();
  });
});

describe("getMemoryStats", () => {
  it("returns null when all levels are empty", async () => {
    vi.mocked(loadSummaryIndex).mockResolvedValue(createEmptyIndex("agent"));
    expect(await getMemoryStats("agent")).toBeNull();
  });

  it("returns correct counts and timestamps", async () => {
    const index = createEmptyIndex("agent");
    index.levels.L1.push(makeEntry("L1", "0001"));
    index.levels.L1.push(makeEntry("L1", "0002"));
    index.levels.L2.push(makeEntry("L2", "0001"));
    index.worker.lastRunAt = Date.now();
    vi.mocked(loadSummaryIndex).mockResolvedValue(index);

    const stats = await getMemoryStats("agent");
    expect(stats).not.toBeNull();
    expect(stats!.totalSummaries).toBe(3);
    expect(stats!.levels).toEqual({ L1: 2, L2: 1, L3: 0 });
  });
});
