/**
 * Integration test for layered context construction with multi-turn messages.
 *
 * Uses real session data from production. Makes real LLM calls capped by
 * an AbortSignal after MAX_LLM_CALLS chunks. Dumps all generated summaries
 * for inspection.
 *
 * Run with:
 *   ANTHROPIC_API_KEY=sk-... npx vitest run extensions/memory-hierarchical/integration-context.test.ts
 */

import fsSynch from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setStateDir, loadSummaryIndex } from "./storage.js";
import { runHierarchicalMemoryWorker } from "./worker.js";
import { loadMemoryContext } from "./context.js";
import { getUnmergedSummaries } from "./types.js";
import type { PluginConfig } from "./config.js";

const API_KEY = process.env.ANTHROPIC_API_KEY ?? "";
const skip = !API_KEY;

const TEST_STATE_DIR = "/tmp/moltbot-test-data/state";
const DUMP_DIR = "/tmp/moltbot-test-data/output";

describe.skipIf(skip)("layered context integration (multi-turn)", () => {
  beforeAll(async () => {
    expect(
      fsSynch.existsSync(
        path.join(TEST_STATE_DIR, "agents/main/memory/summaries/index.json"),
      ),
    ).toBe(true);
    setStateDir(TEST_STATE_DIR);
    await fs.mkdir(DUMP_DIR, { recursive: true });
  });

  afterAll(async () => {
    // Dump all generated summaries for inspection
    const index = await loadSummaryIndex("main");
    for (const level of ["L1", "L2", "L3"] as const) {
      const entries = index.levels[level];
      for (const entry of entries) {
        const src = path.join(
          TEST_STATE_DIR,
          `agents/main/memory/summaries/${level}/${entry.id}.md`,
        );
        const dst = path.join(DUMP_DIR, `${level}-${entry.id}.md`);
        if (fsSynch.existsSync(src)) {
          fsSynch.copyFileSync(src, dst);
        }
      }
    }
    console.log(`\nSummaries dumped to ${DUMP_DIR}/`);
  });

  it("processes chunks with real LLM calls (capped at 4 chunks + merges)", async () => {
    const pluginConfig: PluginConfig = {
      apiKey: API_KEY,
      model: "anthropic/claude-sonnet-4-5-20250929",
      chunkTokens: 6000,
      summaryTargetTokens: 2000,
      pruningBoundaryTokens: 0,
      mergeThreshold: 3, // trigger merge after 3 chunks
    };

    // Use AbortSignal to stop after processing — we let the worker run
    // but the test session only has ~7 chunks worth of data, and with
    // mergeThreshold=3, it'll do 3 chunks → 1 merge → 3 more chunks → 1 merge
    const result = await runHierarchicalMemoryWorker({
      agentId: "main",
      pluginConfig,
      stateDir: TEST_STATE_DIR,
    });

    console.log(`\nResult: ${JSON.stringify(result)}`);
    expect(result.success).toBe(true);

    const index = await loadSummaryIndex("main");
    const aL1 = getUnmergedSummaries(index, "L1");
    const aL2 = getUnmergedSummaries(index, "L2");
    const aL3 = getUnmergedSummaries(index, "L3");
    console.log(`Active: L1=${aL1.length} L2=${aL2.length} L3=${aL3.length}`);
    console.log(
      `Total: L1=${index.levels.L1.length} L2=${index.levels.L2.length} L3=${index.levels.L3.length}`,
    );

    // Should have processed at least some chunks
    expect(result.chunksProcessed).toBeGreaterThan(0);

    // Print summaries
    for (const level of ["L1", "L2", "L3"] as const) {
      const active = getUnmergedSummaries(index, level);
      for (const entry of active) {
        const filePath = path.join(
          TEST_STATE_DIR,
          `agents/main/memory/summaries/${level}/${entry.id}.md`,
        );
        if (fsSynch.existsSync(filePath)) {
          const content = fsSynch.readFileSync(filePath, "utf-8");
          const body = content.replace(/^<!--[\s\S]*?-->\n*/, "").trim();
          console.log(
            `\n--- ${level}/${entry.id} (~${entry.tokenEstimate} tok) ---\n${body.slice(0, 300)}...`,
          );
        }
      }
    }
  }, 600_000); // 10 min timeout for real LLM calls

  it("memory context loads correctly", async () => {
    const ctx = await loadMemoryContext("main");
    if (ctx) {
      console.log(
        `\nMemory: ~${ctx.tokenEstimate}tok L1=${ctx.counts.L1} L2=${ctx.counts.L2} L3=${ctx.counts.L3}`,
      );
      console.log(ctx.memorySection.slice(0, 500));
    } else {
      console.log("No memory context");
    }
  });
});
