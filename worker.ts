/**
 * Background worker for hierarchical memory summarization.
 *
 * Runs on a timer, finds eligible chunks, summarizes them,
 * and merges summaries when thresholds are reached.
 *
 * Context construction follows the non-redundant gradient principle:
 * each compression instance sees the full hierarchy without showing
 * both a summary and its expanded constituents.
 */

import fs from "node:fs";
import path from "node:path";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import type { PluginConfig } from "./config.js";
import { resolveHierarchicalMemoryConfig } from "./config.js";
import type { LayeredContext } from "./prompts.js";
import { acquireSummaryLock } from "./lock.js";
import {
  generateNextSummaryId,
  loadSummaryContents,
  loadSummaryIndex,
  saveSummaryIndex,
  writeSummary,
} from "./storage.js";
import {
  type ChunkToSummarize,
  estimateMessagesTokens,
  getNextLevel,
  getSourceLevel,
  mergeL1ToL2,
  mergeL2ToL3,
  summarizeChunk,
  type SummarizationParams,
} from "./summarize.js";
import {
  getUnmergedSummaries,
  type HierarchicalMemoryConfig,
  type SummaryEntry,
  type SummaryIndex,
} from "./types.js";

const DEFAULT_AGENT_ID = "main";

export type WorkerResult = {
  success: boolean;
  skipped?: "disabled" | "lock_held" | "no_session";
  chunksProcessed?: number;
  mergesPerformed?: number;
  error?: string;
  durationMs?: number;
};

/**
 * Run the hierarchical memory worker for an agent.
 */
export async function runHierarchicalMemoryWorker(params: {
  agentId: string;
  pluginConfig: PluginConfig;
  stateDir: string;
  signal?: AbortSignal;
}): Promise<WorkerResult> {
  const startTime = Date.now();
  const memoryConfig = resolveHierarchicalMemoryConfig(params.pluginConfig);

  // Acquire lock to prevent concurrent runs
  const lock = await acquireSummaryLock(params.agentId);
  if (!lock) {
    return { success: true, skipped: "lock_held" };
  }

  try {
    const result = await runWorkerWithLock({
      agentId: params.agentId,
      pluginConfig: params.pluginConfig,
      memoryConfig,
      stateDir: params.stateDir,
      signal: params.signal,
    });

    return {
      ...result,
      durationMs: Date.now() - startTime,
    };
  } finally {
    await lock.release();
  }
}

async function runWorkerWithLock(params: {
  agentId: string;
  pluginConfig: PluginConfig;
  memoryConfig: HierarchicalMemoryConfig;
  stateDir: string;
  signal?: AbortSignal;
}): Promise<Omit<WorkerResult, "durationMs">> {
  const { agentId, pluginConfig, memoryConfig, stateDir, signal } = params;

  try {
    // Load current state
    const index = await loadSummaryIndex(agentId);

    // Initialize per-session progress tracking (migrate from legacy single-session)
    if (!index.sessionProgress) {
      index.sessionProgress = {};
      if (index.lastSummarizedSessionId && index.lastSummarizedEntryId) {
        index.sessionProgress[index.lastSummarizedSessionId] = index.lastSummarizedEntryId;
      }
    }

    // Get summarization params
    const summarization = resolveSummarizationParams({
      pluginConfig,
      memoryConfig,
      sessionEntry: {},
    });

    if (!summarization) {
      return {
        success: false,
        error: "Failed to resolve summarization parameters (no API key?)",
      };
    }

    // Discover all session JSONL files, sorted oldest first
    const sessionsDir = resolveSessionsDir(stateDir, agentId);
    const sessionFiles = discoverSessionFiles(sessionsDir);

    if (sessionFiles.length === 0) {
      return { success: true, skipped: "no_session" };
    }

    // Phase 1: Find and summarize eligible chunks across ALL sessions
    let chunksProcessed = 0;

    for (const { sessionId, filePath } of sessionFiles) {
      if (signal?.aborted) {
        break;
      }

      const lastEntryId = index.sessionProgress[sessionId] ?? null;

      // For past (completed) sessions, no pruning boundary — summarize everything.
      // For the current (active) session, apply the boundary to protect recent messages.
      const isActiveSession = sessionId === getActiveSessionId(stateDir, agentId);
      const effectiveBoundary = isActiveSession ? memoryConfig.pruningBoundaryTokens : 0;

      const chunks = await findEligibleChunks({
        sessionFile: filePath,
        lastSummarizedEntryId: lastEntryId,
        memoryConfig: { ...memoryConfig, pruningBoundaryTokens: effectiveBoundary },
        sessionId,
      });

      for (const chunk of chunks) {
        if (signal?.aborted) {
          break;
        }

        // Build non-redundant layered context for L1 creation.
        // The chunk's raw messages are shown at the bottom, so we exclude
        // any L1 whose source messages overlap with the chunk or the raw tail.
        const context = await buildL1Context({
          index,
          chunk,
          agentId,
          stateDir,
        });

        // Summarize the chunk
        const summaryContent = await summarizeChunk({
          chunk,
          context,
          config: memoryConfig,
          summarization,
        });

        // Create and save the summary entry
        const summaryId = generateNextSummaryId(index, "L1");
        const entry: SummaryEntry = {
          id: summaryId,
          level: "L1",
          createdAt: Date.now(),
          tokenEstimate: Math.ceil(summaryContent.length / 4),
          sourceLevel: "L0",
          sourceIds: chunk.entryIds,
          sourceSessionId: chunk.sessionId,
          mergedInto: null,
        };

        await writeSummary(entry, summaryContent, agentId);
        index.levels.L1.push(entry);

        // Update per-session progress
        const lastId = chunk.entryIds[chunk.entryIds.length - 1];
        index.sessionProgress[sessionId] = lastId;
        index.lastSummarizedEntryId = lastId;
        index.lastSummarizedSessionId = sessionId;

        chunksProcessed++;

        // Save index periodically (every chunk) so progress isn't lost on crash
        await saveSummaryIndex(index, agentId);
      }
    }

    // Phase 2: Merge until no more merges are possible at any level.
    // Loop because a batch of L1→L2 merges may trigger L2→L3 merges.
    let mergesPerformed = 0;
    let didMerge = true;
    while (didMerge && !signal?.aborted) {
      didMerge = false;
      for (const level of ["L1", "L2"] as const) {
        if (signal?.aborted) {
          break;
        }

        const merged = await maybeMergeLevel({
          index,
          level,
          memoryConfig,
          summarization,
          agentId,
          stateDir,
        });

        if (merged) {
          mergesPerformed++;
          didMerge = true;
          // Save after each merge so progress isn't lost
          await saveSummaryIndex(index, agentId);
        }
      }
    }

    // Save updated index
    index.worker.lastRunAt = Date.now();
    index.worker.lastError = null;
    await saveSummaryIndex(index, agentId);

    return {
      success: true,
      chunksProcessed,
      mergesPerformed,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);

    // Try to save error state
    try {
      const index = await loadSummaryIndex(agentId);
      index.worker.lastRunAt = Date.now();
      index.worker.lastError = errorMessage;
      await saveSummaryIndex(index, agentId);
    } catch {
      // Ignore save errors
    }

    return {
      success: false,
      error: errorMessage,
    };
  }
}

// =============================================================================
// Context construction — non-redundant layered gradient
// =============================================================================

/**
 * Build layered context for L1 creation (raw messages → L1).
 *
 * Gradient: L3 → L2 → L1 → raw tail → [chunk to compress]
 *
 * Anti-redundancy: exclude summaries whose children are expanded below.
 * - L3s are excluded if their constituent L2s are shown in the L2 layer
 * - L2s are excluded if their constituent L1s are shown in the L1 layer
 * - L1s are excluded if their raw messages are the chunk or the tail
 */
async function buildL1Context(params: {
  index: SummaryIndex;
  chunk: ChunkToSummarize;
  agentId: string;
  stateDir: string;
}): Promise<LayeredContext> {
  const { index, chunk, agentId, stateDir } = params;

  // Get all unmerged summaries at each level
  const allL1 = getUnmergedSummaries(index, "L1");
  const allL2 = getUnmergedSummaries(index, "L2");
  const allL3 = getUnmergedSummaries(index, "L3");

  // The chunk's source entry IDs — L1s covering these are excluded
  const chunkEntryIds = new Set(chunk.entryIds);

  // Load the raw tail (uncompressed messages after last summarized entry)
  const rawTail = loadRawTail(stateDir, params.agentId);

  // L1s to show: all unmerged L1s except those whose sourceIds overlap with
  // the chunk being compressed (those are the raw messages shown at the bottom)
  const shownL1 = allL1.filter(
    (l1) => !l1.sourceIds.some((id) => chunkEntryIds.has(id)),
  );
  const shownL1Ids = new Set(shownL1.map((e) => e.id));

  // L2s to show: all unmerged L2s except those whose constituent L1s are all shown
  // (i.e., the L2 is redundant because all its L1s are already in the L1 layer)
  const shownL2 = allL2.filter(
    (l2) => !l2.sourceIds.every((id) => shownL1Ids.has(id)),
  );
  const shownL2Ids = new Set(shownL2.map((e) => e.id));

  // L3s to show: all unmerged L3s except those whose constituent L2s are all shown
  const shownL3 = allL3.filter(
    (l3) => !l3.sourceIds.every((id) => shownL2Ids.has(id)),
  );

  return {
    l3: await loadSummaryContents(shownL3, agentId),
    l2: await loadSummaryContents(shownL2, agentId),
    l1: await loadSummaryContents(shownL1, agentId),
    rawTail,
  };
}

/**
 * Build layered context for L2 creation (L1s → L2).
 *
 * Gradient: L3 → L2 → recent L1s → [L1s to merge] → raw tail
 *
 * Anti-redundancy:
 * - L2s are excluded if their constituent L1s are shown (either in
 *   the recent L1 layer or in the merge batch)
 * - L3s are excluded if their constituent L2s are shown
 */
async function buildL2Context(params: {
  index: SummaryIndex;
  toMerge: SummaryEntry[];
  agentId: string;
  stateDir: string;
}): Promise<LayeredContext> {
  const { index, toMerge, agentId, stateDir } = params;

  const allL1 = getUnmergedSummaries(index, "L1");
  const allL2 = getUnmergedSummaries(index, "L2");
  const allL3 = getUnmergedSummaries(index, "L3");

  const mergeIds = new Set(toMerge.map((e) => e.id));

  // Recent L1s: all unmerged L1s that are NOT being merged
  const recentL1 = allL1.filter((l1) => !mergeIds.has(l1.id));
  const allVisibleL1Ids = new Set([
    ...recentL1.map((e) => e.id),
    ...toMerge.map((e) => e.id),
  ]);

  // L2s: exclude those whose constituent L1s are all visible
  // (either as recent L1s or as the merge batch)
  const shownL2 = allL2.filter(
    (l2) => !l2.sourceIds.every((id) => allVisibleL1Ids.has(id)),
  );
  const shownL2Ids = new Set(shownL2.map((e) => e.id));

  // L3s: exclude those whose constituent L2s are all visible
  const shownL3 = allL3.filter(
    (l3) => !l3.sourceIds.every((id) => shownL2Ids.has(id)),
  );

  const rawTail = loadRawTail(stateDir, agentId);

  return {
    l3: await loadSummaryContents(shownL3, agentId),
    l2: await loadSummaryContents(shownL2, agentId),
    l1: await loadSummaryContents(recentL1, agentId),
    rawTail,
  };
}

/**
 * Build layered context for L3 creation (L2s → L3).
 *
 * Gradient: existing L3s → recent L2s → recent L1s → [L2s to merge] → raw tail
 *
 * Anti-redundancy:
 * - Existing L3s are excluded if their constituent L2s are shown
 *   (either as recent L2s or in the merge batch)
 */
async function buildL3Context(params: {
  index: SummaryIndex;
  toMerge: SummaryEntry[];
  agentId: string;
  stateDir: string;
}): Promise<LayeredContext> {
  const { index, toMerge, agentId, stateDir } = params;

  const allL1 = getUnmergedSummaries(index, "L1");
  const allL2 = getUnmergedSummaries(index, "L2");
  const allL3 = getUnmergedSummaries(index, "L3");

  const mergeIds = new Set(toMerge.map((e) => e.id));

  // Recent L2s: unmerged L2s not being merged
  const recentL2 = allL2.filter((l2) => !mergeIds.has(l2.id));
  const allVisibleL2Ids = new Set([
    ...recentL2.map((e) => e.id),
    ...toMerge.map((e) => e.id),
  ]);

  // L3s: exclude those whose constituent L2s are all visible
  const shownL3 = allL3.filter(
    (l3) => !l3.sourceIds.every((id) => allVisibleL2Ids.has(id)),
  );

  const rawTail = loadRawTail(stateDir, agentId);

  return {
    l3: await loadSummaryContents(shownL3, agentId),
    l2: await loadSummaryContents(recentL2, agentId),
    l1: await loadSummaryContents(allL1, agentId),
    rawTail,
  };
}

/**
 * Load the raw uncompressed message tail from the active session.
 * Returns messages after the last summarized entry.
 */
function loadRawTail(
  stateDir: string,
  agentId: string,
): Array<{ role: string; content?: unknown }> {
  const activeSessionId = getActiveSessionId(stateDir, agentId);
  if (!activeSessionId) {
    return [];
  }

  const sessionFile = resolveSessionTranscriptPath(stateDir, agentId, activeSessionId);

  let sessionManager: SessionManager;
  try {
    sessionManager = SessionManager.open(sessionFile);
  } catch {
    return [];
  }

  const entries = sessionManager.getEntries();
  if (entries.length === 0) {
    return [];
  }

  // Find the last summarized entry in this session
  const storePath = resolveSessionStorePath(stateDir, agentId);
  const store = loadSessionStoreSimple(storePath);
  // We need the per-session progress, but we don't have the index here.
  // Instead, scan from the end — raw tail is everything not yet summarized.
  // For simplicity, load the last N messages as raw tail context.
  // A more precise approach would thread the index through, but this gives
  // the model recent conversation context regardless.
  const messages: Array<{ role: string; content?: unknown }> = [];
  // Take the last ~20 messages as raw tail context
  const startIdx = Math.max(0, entries.length - 20);
  for (let i = startIdx; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.type === "message") {
      messages.push(entry.message as { role: string; content?: unknown });
    }
  }

  return messages;
}

// =============================================================================
// Chunk discovery
// =============================================================================

/**
 * Find chunks of messages eligible for summarization.
 */
async function findEligibleChunks(params: {
  sessionFile: string;
  lastSummarizedEntryId: string | null;
  memoryConfig: HierarchicalMemoryConfig;
  sessionId: string;
}): Promise<ChunkToSummarize[]> {
  const { sessionFile, lastSummarizedEntryId, memoryConfig, sessionId } = params;

  let sessionManager: SessionManager;
  try {
    sessionManager = SessionManager.open(sessionFile);
  } catch {
    return []; // Session file doesn't exist or is invalid
  }

  try {
    const entries = sessionManager.getEntries();

    if (entries.length === 0) {
      return [];
    }

    // Walk entries from the end to find the cutoff index: everything before
    // this index is "old enough" to summarize (at least pruningBoundaryTokens
    // behind the conversation head). For completed sessions (boundary = 0),
    // everything is eligible.
    let cutoffIndex: number;
    if (memoryConfig.pruningBoundaryTokens === 0) {
      // No boundary — summarize everything (completed session)
      cutoffIndex = entries.length;
    } else {
      let tailTokens = 0;
      cutoffIndex = -1;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.type !== "message") {
          continue;
        }
        const msg = entry.message as { role: string; content?: unknown };
        tailTokens += estimateMessagesTokens([msg]);
        if (tailTokens >= memoryConfig.pruningBoundaryTokens) {
          cutoffIndex = i;
          break;
        }
      }
    }

    if (cutoffIndex <= 0) {
      return []; // Not enough history yet
    }

    // Find start position (after lastSummarizedEntryId)
    let startIndex = 0;
    if (lastSummarizedEntryId) {
      const lastIdx = entries.findIndex((e) => e.id === lastSummarizedEntryId);
      if (lastIdx >= 0) {
        startIndex = lastIdx + 1;
      }
    }

    // Build chunks from eligible entries (startIndex..cutoffIndex)
    const chunks: ChunkToSummarize[] = [];
    let currentChunk: ChunkToSummarize = {
      messages: [],
      entryIds: [],
      sessionId,
      tokenEstimate: 0,
    };

    for (let i = startIndex; i < cutoffIndex; i++) {
      const entry = entries[i];

      // Skip non-message entries
      if (entry.type !== "message") {
        continue;
      }

      const msg = entry.message as { role: string; content?: unknown };
      const msgTokens = estimateMessagesTokens([msg]);

      currentChunk.messages.push(msg);
      currentChunk.entryIds.push(entry.id);
      currentChunk.tokenEstimate += msgTokens;

      // Check if chunk is big enough
      if (currentChunk.tokenEstimate >= memoryConfig.chunkTokens) {
        // Ensure we end on a complete turn (assistant message)
        if (msg.role === "assistant") {
          chunks.push(currentChunk);
          currentChunk = {
            messages: [],
            entryIds: [],
            sessionId,
            tokenEstimate: 0,
          };
        }
      }
    }

    // Don't add partial chunks - they'll be picked up next time

    return chunks;
  } finally {
    // SessionManager doesn't have dispose in all versions, but we're done with it
  }
}

// =============================================================================
// Merge logic
// =============================================================================

/**
 * Merge summaries at a level if threshold is reached.
 */
async function maybeMergeLevel(params: {
  index: SummaryIndex;
  level: "L1" | "L2";
  memoryConfig: HierarchicalMemoryConfig;
  summarization: SummarizationParams;
  agentId: string;
  stateDir: string;
}): Promise<boolean> {
  const { index, level, memoryConfig, summarization, agentId, stateDir } = params;

  const unmerged = getUnmergedSummaries(index, level);

  if (unmerged.length < memoryConfig.mergeThreshold) {
    return false; // Not enough to merge yet
  }

  const nextLevel = getNextLevel(level);
  if (!nextLevel) {
    return false; // Already at max level
  }

  // Take exactly mergeThreshold entries to maintain fixed merge cadence
  const toMerge = unmerged.slice(0, memoryConfig.mergeThreshold);

  // Load summary contents for the batch being merged
  const summaryContents = await loadSummaryContents(toMerge, agentId);

  // Build non-redundant layered context for this merge level
  let mergedContent: string;
  if (nextLevel === "L2") {
    const context = await buildL2Context({ index, toMerge, agentId, stateDir });
    mergedContent = await mergeL1ToL2({
      summariesToMerge: summaryContents,
      context,
      config: memoryConfig,
      summarization,
    });
  } else {
    // nextLevel === "L3"
    const context = await buildL3Context({ index, toMerge, agentId, stateDir });
    mergedContent = await mergeL2ToL3({
      summariesToMerge: summaryContents,
      context,
      config: memoryConfig,
      summarization,
    });
  }

  // Create merged entry
  const mergedId = generateNextSummaryId(index, nextLevel);
  const mergedEntry: SummaryEntry = {
    id: mergedId,
    level: nextLevel,
    createdAt: Date.now(),
    tokenEstimate: Math.ceil(mergedContent.length / 4),
    sourceLevel: getSourceLevel(nextLevel),
    sourceIds: toMerge.map((s) => s.id),
    mergedInto: null,
  };

  // Save merged summary
  await writeSummary(mergedEntry, mergedContent, agentId);
  index.levels[nextLevel].push(mergedEntry);

  // Mark source summaries as merged
  for (const summary of toMerge) {
    summary.mergedInto = mergedId;
  }

  return true;
}

// =============================================================================
// Summarization params
// =============================================================================

/**
 * Resolve parameters needed for summarization.
 * Uses the API key from plugin config instead of the complex auth system.
 */
function resolveSummarizationParams(params: {
  pluginConfig: PluginConfig;
  memoryConfig: HierarchicalMemoryConfig;
  sessionEntry: { model?: string };
}): SummarizationParams | null {
  const { pluginConfig, memoryConfig, sessionEntry } = params;

  // Determine model to use
  const modelSpec =
    memoryConfig.model ?? sessionEntry.model ?? "anthropic/claude-sonnet-4-5-20250929";
  const [provider, model] = modelSpec.includes("/")
    ? modelSpec.split("/", 2)
    : ["anthropic", modelSpec];

  const apiKey = pluginConfig.apiKey;
  if (!apiKey) {
    return null;
  }

  return {
    model,
    provider,
    apiKey,
  };
}

// =============================================================================
// Inline session helpers (replacing core imports)
// =============================================================================

/** Resolve the session store path for an agent */
function resolveSessionStorePath(stateDir: string, agentId?: string): string {
  const id = agentId ?? DEFAULT_AGENT_ID;
  return path.join(stateDir, "agents", id, "sessions", "sessions.json");
}

/** Resolve the session transcript JSONL path */
function resolveSessionTranscriptPath(
  stateDir: string,
  agentId: string,
  sessionId: string,
): string {
  return path.join(stateDir, "agents", agentId, "sessions", `${sessionId}.jsonl`);
}

/** Load the session store (simplified — just reads JSON) */
function loadSessionStoreSimple(
  storePath: string,
): Record<string, { sessionId?: string; model?: string }> {
  try {
    const raw = fs.readFileSync(storePath, "utf-8");
    return JSON.parse(raw) as Record<string, { sessionId?: string; model?: string }>;
  } catch {
    return {};
  }
}

/** Resolve the sessions directory for an agent */
function resolveSessionsDir(stateDir: string, agentId: string): string {
  return path.join(stateDir, "agents", agentId ?? DEFAULT_AGENT_ID, "sessions");
}

/** Discover all session JSONL files, sorted oldest first by mtime */
function discoverSessionFiles(
  sessionsDir: string,
): Array<{ sessionId: string; filePath: string }> {
  try {
    const entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
    const jsonlFiles = entries
      .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
      .map((e) => {
        const filePath = path.join(sessionsDir, e.name);
        const sessionId = e.name.replace(/\.jsonl$/, "");
        const mtime = fs.statSync(filePath).mtimeMs;
        return { sessionId, filePath, mtime };
      })
      .sort((a, b) => a.mtime - b.mtime); // oldest first
    return jsonlFiles;
  } catch {
    return [];
  }
}

/** Get the active session ID from the session store */
function getActiveSessionId(stateDir: string, agentId: string): string | null {
  const storePath = resolveSessionStorePath(stateDir, agentId);
  const store = loadSessionStoreSimple(storePath);
  return store[`agent:${agentId}:main`]?.sessionId ?? null;
}
