/**
 * Hierarchical Memory Plugin for OpenClaw
 *
 * A 2048-style autobiographical memory compression system.
 * Continuously summarizes conversation chunks in the background,
 * creating layers of progressively compressed context (L1 → L2 → L3).
 *
 * Integration points:
 * - before_agent_start hook: injects memory section into system prompt
 * - registerService: background worker for periodic summarization
 * - registerCli: memory-hierarchical status/inspect commands
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { parsePluginConfig, resolveHierarchicalMemoryConfig, type PluginConfig } from "./config.js";
import { loadMemoryContext, getMemoryStats, hasMemoryData } from "./context.js";
import { setStateDir, hasSummaries, loadSummaryIndex, readSummary, resolveSummariesDir } from "./storage.js";
import type { SummaryEntry, SummaryLevel } from "./types.js";
import { startHierarchicalMemoryTimer, type HierarchicalMemoryTimerHandle } from "./timer.js";

function formatAge(ms: number): string {
  if (ms < 0) {
    return "future";
  }
  if (ms < 60_000) {
    return `${Math.floor(ms / 1000)}s ago`;
  }
  if (ms < 3600_000) {
    return `${Math.floor(ms / 60_000)}m ago`;
  }
  if (ms < 86400_000) {
    return `${Math.floor(ms / 3600_000)}h ago`;
  }
  return `${Math.floor(ms / 86400_000)}d ago`;
}

export default {
  id: "memory-hierarchical",
  name: "Hierarchical Memory",
  description: "2048-style autobiographical memory compression for long-running conversations",

  register(api: OpenClawPluginApi) {
    const cfg = parsePluginConfig(api.pluginConfig);
    const resolvedCfg = resolveHierarchicalMemoryConfig(cfg);
    let timer: HierarchicalMemoryTimerHandle | null = null;

    // Inject memory into system prompt before each agent run
    api.on("before_agent_start", async (_event, ctx) => {
      const agentId = ctx.agentId ?? "main";
      try {
        const memCtx = await loadMemoryContext(agentId, resolvedCfg.injectionBudget);
        if (memCtx) {
          api.logger.debug?.(
            `loaded hierarchical memory: L1=${memCtx.counts.L1} L2=${memCtx.counts.L2} L3=${memCtx.counts.L3} (~${memCtx.tokenEstimate} tokens)`,
          );
          return {
            injectMessages: [
              {
                role: "assistant",
                content: [{ type: "text", text: memCtx.memorySection }],
                provider: "anthropic",
                model: "injected-memory",
                api: "messages",
                usage: { input: 0, output: 0, totalTokens: 0 },
                stopReason: "end_turn",
              },
            ],
          };
        }
      } catch (err) {
        api.logger.warn(
          `failed to load hierarchical memory: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    // Background worker for summarization
    api.registerService({
      id: "memory-hierarchical-worker",
      start: async (ctx) => {
        // Set state directory for storage module
        setStateDir(ctx.stateDir);

        timer = startHierarchicalMemoryTimer({
          agentId: "main",
          pluginConfig: cfg,
          stateDir: ctx.stateDir,
          log: {
            info: (msg) => ctx.logger.info(msg),
            warn: (msg) => ctx.logger.warn(msg),
            error: (msg) => ctx.logger.error(msg),
          },
        });
      },
      stop: async () => {
        timer?.stop();
      },
    });

    // CLI commands
    api.registerCli(
      ({ program, logger }) => {
        const cmd = program
          .command("memory-hierarchical")
          .description("Hierarchical memory (autobiographical summaries)");

        cmd
          .command("status")
          .description("Show hierarchical memory status and statistics")
          .option("--agent <id>", "Agent id (default: main)")
          .option("--json", "Print JSON")
          .action(async (opts: { agent?: string; json?: boolean }) => {
            const agentId = opts.agent ?? "main";
            const hasData = await hasSummaries(agentId);

            if (opts.json) {
              const stats = hasData ? await getMemoryStats(agentId) : null;
              logger.info(
                JSON.stringify(
                  { agentId, enabled: true, hasData, stats, summariesDir: resolveSummariesDir(agentId) },
                  null,
                  2,
                ),
              );
              return;
            }

            logger.info("Hierarchical Memory Status");
            logger.info("");
            logger.info(`  Agent:   ${agentId}`);
            logger.info(`  Enabled: yes`);
            logger.info(`  Storage: ${resolveSummariesDir(agentId)}`);
            logger.info("");

            if (!hasData) {
              logger.info("  No memory data yet.");
              return;
            }

            const stats = await getMemoryStats(agentId);
            if (!stats) {
              logger.info("  No summaries found.");
              return;
            }

            logger.info("  Summaries:");
            logger.info(`    L1 (recent):     ${stats.levels.L1}`);
            logger.info(`    L2 (earlier):    ${stats.levels.L2}`);
            logger.info(`    L3 (long-term):  ${stats.levels.L3}`);
            logger.info(`    ${"─".repeat(20)}`);
            logger.info(`    Total:           ${stats.totalSummaries}`);
            logger.info("");
            if (stats.lastSummarizedAt) {
              logger.info(`  Last summarized: ${formatAge(Date.now() - stats.lastSummarizedAt)}`);
            }
            if (stats.lastWorkerRun) {
              logger.info(`  Last worker run: ${formatAge(Date.now() - stats.lastWorkerRun)}`);
            }
          });

        cmd
          .command("inspect")
          .description("View hierarchical memory summaries")
          .option("--agent <id>", "Agent id (default: main)")
          .option("--level <level>", "Filter by level (L1, L2, or L3)")
          .option("--limit <n>", "Maximum summaries per level", "5")
          .option("--json", "Print JSON")
          .action(
            async (opts: { agent?: string; level?: string; limit?: string; json?: boolean }) => {
              const agentId = opts.agent ?? "main";
              const limit = parseInt(opts.limit ?? "5", 10);
              const validLevels = ["L1", "L2", "L3"];

              if (opts.level && !validLevels.includes(opts.level.toUpperCase())) {
                logger.error(
                  `Invalid level: ${opts.level}. Must be one of: ${validLevels.join(", ")}`,
                );
                return;
              }
              const filterLevel = opts.level?.toUpperCase() as SummaryLevel | undefined;

              const hasData = await hasSummaries(agentId);
              if (!hasData) {
                if (opts.json) {
                  logger.info(JSON.stringify({ agentId, summaries: [] }, null, 2));
                } else {
                  logger.info("No memory data yet.");
                }
                return;
              }

              const index = await loadSummaryIndex(agentId);
              const summariesToShow: Array<{ entry: SummaryEntry; content: string }> = [];
              const levels: SummaryLevel[] = filterLevel ? [filterLevel] : ["L3", "L2", "L1"];

              for (const level of levels) {
                const entries = index.levels[level]
                  .filter((e) => !e.mergedInto)
                  .toSorted((a, b) => b.createdAt - a.createdAt); // Node 22+ baseline

                for (const entry of entries.slice(0, limit)) {
                  const result = await readSummary(level, entry.id, agentId);
                  if (result) {
                    summariesToShow.push({ entry, content: result.content });
                  }
                }
              }

              if (opts.json) {
                logger.info(
                  JSON.stringify(
                    {
                      agentId,
                      summaries: summariesToShow.map(({ entry, content }) => ({
                        id: entry.id,
                        level: entry.level,
                        createdAt: entry.createdAt,
                        tokenEstimate: entry.tokenEstimate,
                        content,
                      })),
                    },
                    null,
                    2,
                  ),
                );
                return;
              }

              logger.info("Memory Summaries");
              logger.info(`Agent: ${agentId}`);
              if (filterLevel) {
                logger.info(`Level: ${filterLevel}`);
              }
              logger.info("");

              if (summariesToShow.length === 0) {
                logger.info("No active summaries found.");
                return;
              }

              for (const { entry, content } of summariesToShow) {
                const header = `[${entry.level}] ${entry.id} - ${formatAge(Date.now() - entry.createdAt)} (~${entry.tokenEstimate} tokens)`;
                logger.info(header);
                logger.info("─".repeat(60));
                logger.info(content);
                logger.info("");
              }
            },
          );
      },
      { commands: ["memory-hierarchical"] },
    );
  },
};
