/**
 * Context injection for hierarchical memory.
 *
 * Loads summaries and formats them for injection into the system prompt.
 * Uses per-layer token budgets with waterfall carryover (L3 → L2 → L1).
 */

import { hasSummaries, loadSummaryIndex, readSummary } from "./storage.js";
import { DEFAULT_INJECTION_BUDGET, getAllSummariesForContext, type InjectionBudget, type SummaryEntry } from "./types.js";

export type MemoryContext = {
  /** Formatted memory section to inject into system prompt */
  memorySection: string;
  /** Number of summaries at each level */
  counts: {
    L1: number;
    L2: number;
    L3: number;
  };
  /** Estimated token count of the memory section */
  tokenEstimate: number;
};

/** Estimate tokens from a string (chars / 4) */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Load summaries oldest-first within a token budget.
 * Reads each .md file, measures actual size, stops when budget is exhausted.
 * Returns the loaded contents and total tokens used.
 */
export async function loadSummariesWithBudget(
  entries: SummaryEntry[],
  budgetTokens: number,
  agentId?: string,
): Promise<{ contents: string[]; tokensUsed: number }> {
  const contents: string[] = [];
  let tokensUsed = 0;

  for (const entry of entries) {
    const result = await readSummary(entry.level, entry.id, agentId);
    if (!result) continue;

    const tokens = estimateTokens(result.content);
    if (tokensUsed + tokens > budgetTokens && contents.length > 0) {
      break;
    }

    contents.push(result.content);
    tokensUsed += tokens;
  }

  return { contents, tokensUsed };
}

/**
 * Load and format hierarchical memory for system prompt injection.
 * Applies per-layer token budgets with waterfall carryover.
 */
export async function loadMemoryContext(
  agentId?: string,
  injectionBudget?: InjectionBudget,
): Promise<MemoryContext | null> {
  if (!(await hasSummaries(agentId))) {
    return null;
  }

  const budget = injectionBudget ?? DEFAULT_INJECTION_BUDGET;
  const index = await loadSummaryIndex(agentId);
  const allSummaries = getAllSummariesForContext(index);

  // Fill L3 within its budget
  const L3Result = await loadSummariesWithBudget(allSummaries.L3, budget.L3, agentId);
  let carryover = budget.L3 - L3Result.tokensUsed;

  // Fill L2 within its budget + carryover from L3
  const L2Result = await loadSummariesWithBudget(allSummaries.L2, budget.L2 + carryover, agentId);
  carryover = budget.L2 + carryover - L2Result.tokensUsed;

  // Fill L1 within its budget + carryover from L2
  const L1Result = await loadSummariesWithBudget(allSummaries.L1, budget.L1 + carryover, agentId);

  if (L3Result.contents.length === 0 && L2Result.contents.length === 0 && L1Result.contents.length === 0) {
    return null;
  }

  const memorySection = formatMemorySection(L3Result.contents, L2Result.contents, L1Result.contents);
  const tokenEstimate = estimateTokens(memorySection);

  return {
    memorySection,
    counts: {
      L1: L1Result.contents.length,
      L2: L2Result.contents.length,
      L3: L3Result.contents.length,
    },
    tokenEstimate,
  };
}

/**
 * Format summaries into a memory section for the system prompt.
 */
function formatMemorySection(L3: string[], L2: string[], L1: string[]): string {
  const sections: string[] = [];

  sections.push("## My memories of our conversation\n");
  sections.push("(These are my autobiographical memories from our ongoing relationship.)\n");

  if (L3.length > 0) {
    sections.push("\n### Long-term memory\n");
    sections.push(L3.join("\n\n---\n\n"));
  }

  if (L2.length > 0) {
    sections.push("\n### Earlier context\n");
    sections.push(L2.join("\n\n---\n\n"));
  }

  if (L1.length > 0) {
    sections.push("\n### Recent memory\n");
    sections.push(L1.join("\n\n---\n\n"));
  }

  return sections.join("\n");
}

/**
 * Get the last summarized entry ID from the index.
 * Used to filter recent messages (only include those after this ID).
 */
export async function getLastSummarizedEntryId(agentId?: string): Promise<string | null> {
  try {
    const index = await loadSummaryIndex(agentId);
    return index.lastSummarizedEntryId;
  } catch {
    return null;
  }
}

/**
 * Check if hierarchical memory has any data for an agent.
 */
export async function hasMemoryData(agentId?: string): Promise<boolean> {
  return hasSummaries(agentId);
}

/**
 * Get summary statistics for display.
 */
export async function getMemoryStats(agentId?: string): Promise<{
  totalSummaries: number;
  levels: { L1: number; L2: number; L3: number };
  lastSummarizedAt: number | null;
  lastWorkerRun: number | null;
} | null> {
  try {
    const index = await loadSummaryIndex(agentId);

    const L1Count = index.levels.L1.length;
    const L2Count = index.levels.L2.length;
    const L3Count = index.levels.L3.length;

    if (L1Count === 0 && L2Count === 0 && L3Count === 0) {
      return null;
    }

    // Find most recent summary timestamp
    let lastSummarizedAt: number | null = null;
    for (const level of [index.levels.L1, index.levels.L2, index.levels.L3]) {
      for (const summary of level) {
        if (!lastSummarizedAt || summary.createdAt > lastSummarizedAt) {
          lastSummarizedAt = summary.createdAt;
        }
      }
    }

    return {
      totalSummaries: L1Count + L2Count + L3Count,
      levels: { L1: L1Count, L2: L2Count, L3: L3Count },
      lastSummarizedAt,
      lastWorkerRun: index.worker.lastRunAt,
    };
  } catch {
    return null;
  }
}
