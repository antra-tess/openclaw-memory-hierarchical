/**
 * Hierarchical Memory System Types
 *
 * A 2048-style compression system for long-running conversations.
 * Chunks of ~6k tokens are summarized to ~1k, then 6 summaries merge into 1.
 */

export type SummaryLevel = "L1" | "L2" | "L3";

export type SummaryEntry = {
  /** Unique ID within the level (e.g., "0001") */
  id: string;

  /** When this summary was created */
  createdAt: number;

  /** Estimated token count of the summary */
  tokenEstimate: number;

  /** What level this summary belongs to */
  level: SummaryLevel;

  /** Source level that was summarized */
  sourceLevel: "L0" | "L1" | "L2";

  /**
   * IDs of source items:
   * - For L1: entry IDs from the session JSONL
   * - For L2/L3: summary IDs from the lower level
   */
  sourceIds: string[];

  /** Session ID this summary originated from (for L1 only) */
  sourceSessionId?: string;

  /** If merged into a higher level, the ID of that summary */
  mergedInto: string | null;
};

export type SummaryIndex = {
  /** Schema version for migrations */
  version: 1;

  /** Agent this index belongs to */
  agentId: string;

  /** Last entry ID from JSONL that was summarized (legacy, single-session) */
  lastSummarizedEntryId: string | null;

  /** Session ID of the last summarized entry (legacy, single-session) */
  lastSummarizedSessionId: string | null;

  /** Per-session progress tracking (maps sessionId → last summarized entry ID) */
  sessionProgress?: Record<string, string>;

  /** Summaries organized by level */
  levels: {
    L1: SummaryEntry[];
    L2: SummaryEntry[];
    L3: SummaryEntry[];
  };

  /** Worker state */
  worker: {
    lastRunAt: number | null;
    lastRunDurationMs: number | null;
    lastError: string | null;
  };
};

export type InjectionBudget = {
  /** Token budget for L3 (long-term) summaries (default: 30000) */
  L3: number;
  /** Token budget for L2 (earlier context) summaries (default: 30000) */
  L2: number;
  /** Token budget for L1 (recent) summaries (default: 30000) */
  L1: number;
  /** Token budget for raw conversation tail (default: 50000, reserved for future use) */
  tail: number;
};

export type HierarchicalMemoryConfig = {
  /** Enable the hierarchical memory system (default: false) */
  enabled: boolean;

  /** How often the worker runs in milliseconds (default: 300000 = 5 min) */
  workerIntervalMs: number;

  /** Minimum tokens in a chunk before summarization (default: 6000) */
  chunkTokens: number;

  /** Target token count for summaries (default: 1000) */
  summaryTargetTokens: number;

  /** Number of summaries before merging to next level (default: 6) */
  mergeThreshold: number;

  /** Messages must be this many tokens behind current to be eligible (default: 30000) */
  pruningBoundaryTokens: number;

  /** Model to use for summarization (default: session's model) */
  model?: string;

  /** Maximum levels (default: 3) */
  maxLevels: number;

  /** Per-layer token budgets for memory injection. Unused budget cascades from L3 → L2 → L1. */
  injectionBudget: InjectionBudget;
};

export const DEFAULT_INJECTION_BUDGET: InjectionBudget = {
  L3: 30_000,
  L2: 30_000,
  L1: 30_000,
  tail: 50_000,
};

export const DEFAULT_HIERARCHICAL_MEMORY_CONFIG: HierarchicalMemoryConfig = {
  enabled: false,
  workerIntervalMs: 5 * 60 * 1000, // 5 minutes
  chunkTokens: 6000,
  summaryTargetTokens: 2000,
  mergeThreshold: 6,
  pruningBoundaryTokens: 30000,
  maxLevels: 3,
  injectionBudget: { ...DEFAULT_INJECTION_BUDGET },
};

export function createEmptyIndex(agentId: string): SummaryIndex {
  return {
    version: 1,
    agentId,
    lastSummarizedEntryId: null,
    lastSummarizedSessionId: null,
    levels: {
      L1: [],
      L2: [],
      L3: [],
    },
    worker: {
      lastRunAt: null,
      lastRunDurationMs: null,
      lastError: null,
    },
  };
}

/** Get summaries that haven't been merged into a higher level */
export function getUnmergedSummaries(index: SummaryIndex, level: SummaryLevel): SummaryEntry[] {
  return index.levels[level].filter((s) => s.mergedInto === null);
}

/** Get all summaries for context injection (oldest to newest, including merged) */
export function getAllSummariesForContext(index: SummaryIndex): {
  L3: SummaryEntry[];
  L2: SummaryEntry[];
  L1: SummaryEntry[];
} {
  const sortById = (a: SummaryEntry, b: SummaryEntry) => a.id.localeCompare(b.id);
  return {
    L3: [...index.levels.L3].sort(sortById),
    L2: [...index.levels.L2].sort(sortById),
    L1: [...index.levels.L1].sort(sortById),
  };
}
