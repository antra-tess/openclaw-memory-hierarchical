/**
 * End-to-end integration test for the hierarchical memory plugin.
 *
 * Requires a real Anthropic API key. Run with:
 *   ANTHROPIC_API_KEY=sk-... npx vitest run extensions/memory-hierarchical/integration-e2e.test.ts
 *
 * Skipped by default in CI (no API key).
 */

import fs from "node:fs/promises";
import fsSynch from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setStateDir } from "./storage.js";
import { runHierarchicalMemoryWorker, type WorkerResult } from "./worker.js";
import { loadMemoryContext } from "./context.js";
import { getMemoryStats } from "./context.js";
import type { PluginConfig } from "./config.js";

const API_KEY = process.env.ANTHROPIC_API_KEY ?? "";
const skip = !API_KEY;

/** Generate an 8-char hex ID like SessionManager expects */
function hexId(): string {
  return crypto.randomBytes(4).toString("hex");
}

/**
 * Build a realistic session JSONL file with proper SessionManager format.
 * Version 3, with session header, parentId chain, ISO timestamps.
 */
function buildSessionJSONL(
  sessionId: string,
  messages: Array<{ role: string; content: string }>,
): string {
  const lines: string[] = [];

  // Session header (first line, no id/parentId)
  lines.push(
    JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd: "/tmp/test-project",
    }),
  );

  let lastId: string | null = null;
  for (const msg of messages) {
    const entryId = hexId();
    const ts = new Date().toISOString();

    if (msg.role === "user") {
      lines.push(
        JSON.stringify({
          type: "message",
          id: entryId,
          parentId: lastId,
          timestamp: ts,
          message: {
            role: "user",
            content: msg.content,
            timestamp: Date.now(),
          },
        }),
      );
    } else {
      lines.push(
        JSON.stringify({
          type: "message",
          id: entryId,
          parentId: lastId,
          timestamp: ts,
          message: {
            role: "assistant",
            content: [{ type: "text", text: msg.content }],
            provider: "anthropic",
            model: "claude-sonnet-4-5-20250929",
            api: "messages",
            usage: {
              input: 100,
              output: 200,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 300,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          },
        }),
      );
    }
    lastId = entryId;
  }

  return lines.join("\n") + "\n";
}

describe.skipIf(skip)("hierarchical memory plugin E2E", () => {
  let tempDir: string;
  let agentId: string;
  let pluginConfig: PluginConfig;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "hmem-e2e-"));
    agentId = "main";
    pluginConfig = {
      apiKey: API_KEY,
      model: "anthropic/claude-sonnet-4-5-20250929",
      chunkTokens: 500,
      pruningBoundaryTokens: 200,
      mergeThreshold: 3,
    };
    setStateDir(tempDir);

    const sessionsDir = path.join(tempDir, "agents", agentId, "sessions");
    await fs.mkdir(sessionsDir, { recursive: true });

    // Session store
    const sessionStore = {
      [`agent:${agentId}:main`]: {
        sessionId: "test-session-001",
        model: "anthropic/claude-sonnet-4-5-20250929",
      },
    };
    fsSynch.writeFileSync(
      path.join(sessionsDir, "sessions.json"),
      JSON.stringify(sessionStore),
    );

    // Build a realistic conversation transcript
    const messages = [
      {
        role: "user",
        content:
          "Hi! I'm working on a TypeScript project. I need help with async/await patterns for handling multiple API calls that depend on each other.",
      },
      {
        role: "assistant",
        content:
          "I'd be happy to help with TypeScript async/await! For sequential dependent calls, you chain them naturally with await. For example: `const user = await fetchUser(id); const orders = await fetchOrders(user.id);`. Each await pauses until the promise resolves. For error handling, wrap in try/catch. Want me to show parallel patterns too?",
      },
      {
        role: "user",
        content:
          "Yes, what about when I have some calls that can run in parallel? Like fetching a user's profile and their notifications at the same time?",
      },
      {
        role: "assistant",
        content:
          "Use Promise.all for independent parallel calls: `const [profile, notifications] = await Promise.all([fetchProfile(userId), fetchNotifications(userId)]);`. This runs both requests simultaneously. If you want partial failure handling, use Promise.allSettled instead. It won't reject if one promise fails — you get the status of each.",
      },
      {
        role: "user",
        content:
          "Great explanation! Now I want to talk about something different. I'm setting up a CI/CD pipeline with GitHub Actions for this project. Any tips for a TypeScript monorepo?",
      },
      {
        role: "assistant",
        content:
          "For a TypeScript monorepo CI/CD with GitHub Actions: 1) Cache pnpm store and node_modules, 2) Use matrix strategy for multiple Node versions, 3) Separate jobs for lint/test/build/deploy, 4) Use concurrency groups to cancel outdated runs, 5) Use path filters so changes in one package don't rebuild everything. I recommend turbo or nx for build orchestration across packages.",
      },
      {
        role: "user",
        content:
          "I chose turborepo. Can you show me a workflow that runs tests on PR and deploys to staging on merge to main? We also need to run database migrations before deploy.",
      },
      {
        role: "assistant",
        content:
          "Here's a solid turborepo CI/CD setup: Use `on: pull_request` for the test job running `turbo run lint test --filter=...[origin/main]` to only test changed packages. Then a deploy job with `if: github.ref == 'refs/heads/main'` and `needs: test`. Run migrations first with `turbo run db:migrate`, then `turbo run deploy`. Add caching: `actions/cache` with key based on lockfile hash. Set `concurrency: { group: ${{ github.workflow }}-${{ github.ref }}, cancel-in-progress: true }` to avoid duplicate runs.",
      },
      {
        role: "user",
        content:
          "Perfect. One last thing — my colleague prefers using Jenkins over GitHub Actions. Can you compare them for TypeScript projects?",
      },
      {
        role: "assistant",
        content:
          "GitHub Actions vs Jenkins for TypeScript: Actions is better for most TS projects because: 1) Zero infrastructure to maintain (hosted runners), 2) Native GitHub integration (status checks, PR comments), 3) Huge marketplace of pre-built actions, 4) YAML config lives with code. Jenkins wins if you need: on-prem/air-gapped environments, complex pipeline orchestration with shared libraries, or existing Jenkins infrastructure. For a modern TS monorepo, Actions is the clear choice unless you have specific enterprise requirements.",
      },
      {
        role: "user",
        content:
          "Thanks! That's very helpful. Let me also ask about testing strategies for React components in our monorepo.",
      },
      {
        role: "assistant",
        content:
          "For React testing in a monorepo: Use Vitest (faster than Jest, native ESM support). Layer your tests: 1) Unit tests with @testing-library/react for component behavior, 2) Integration tests for connected components with MSW for API mocking, 3) E2E with Playwright for critical user flows. In turbo, configure test tasks per package. Share test utilities via an internal `@your-scope/test-utils` package. Mock shared services at the boundary, not deep internals.",
      },
    ];

    const jsonl = buildSessionJSONL("test-session-001", messages);
    fsSynch.writeFileSync(path.join(sessionsDir, "test-session-001.jsonl"), jsonl);
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("worker creates L1 summaries from session transcript", async () => {
    const result: WorkerResult = await runHierarchicalMemoryWorker({
      agentId,
      pluginConfig,
      stateDir: tempDir,
    });

    console.log("Worker result:", JSON.stringify(result, null, 2));

    expect(result.success).toBe(true);
    expect(result.skipped).toBeUndefined();
    expect(result.chunksProcessed).toBeGreaterThan(0);

    const stats = await getMemoryStats(agentId);
    expect(stats).not.toBeNull();
    expect(stats!.levels.L1).toBeGreaterThan(0);
    console.log(`Stats: L1=${stats!.levels.L1} L2=${stats!.levels.L2} L3=${stats!.levels.L3}`);
  }, 120_000);

  it("loadMemoryContext returns formatted memory section after summarization", async () => {
    await runHierarchicalMemoryWorker({
      agentId,
      pluginConfig,
      stateDir: tempDir,
    });

    const ctx = await loadMemoryContext(agentId);
    expect(ctx).not.toBeNull();
    expect(ctx!.memorySection).toContain("## My memories of our conversation");
    expect(ctx!.counts.L1).toBeGreaterThan(0);
    expect(ctx!.tokenEstimate).toBeGreaterThan(0);

    console.log(`Memory section (~${ctx!.tokenEstimate} tokens):`);
    console.log(ctx!.memorySection.slice(0, 500) + "...");
  }, 120_000);

  it("second worker run is idempotent (no new chunks from already-summarized messages)", async () => {
    const first = await runHierarchicalMemoryWorker({
      agentId,
      pluginConfig,
      stateDir: tempDir,
    });
    expect(first.success).toBe(true);

    const second = await runHierarchicalMemoryWorker({
      agentId,
      pluginConfig,
      stateDir: tempDir,
    });
    expect(second.success).toBe(true);
    expect(second.chunksProcessed).toBe(0); // Nothing new to summarize
  }, 120_000);
});
