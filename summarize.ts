/**
 * Summarization logic for hierarchical memory.
 *
 * Builds multi-turn conversation arrays and sends them to the LLM.
 * The compression instance sees the conversation as its own history,
 * with a Context Manager asking it to form memories.
 */

import type { HierarchicalMemoryConfig, SummaryLevel } from "./types.js";
import {
  type ConversationMessage,
  type LayeredContext,
  buildL1Messages,
  buildL2Messages,
  buildL3Messages,
} from "./prompts.js";

export type SummarizationParams = {
  /** Model to use for summarization */
  model: string;
  /** Provider for the model */
  provider: string;
  /** API key for the provider */
  apiKey: string;
  /** Abort signal */
  signal?: AbortSignal;
  /** Target token count for the summary */
  targetTokens?: number;
};

export type ChunkToSummarize = {
  /** Messages in this chunk */
  messages: Array<{ role: string; content?: unknown }>;
  /** Entry IDs covered by this chunk */
  entryIds: string[];
  /** Session ID these entries came from */
  sessionId: string;
  /** Estimated token count of the chunk */
  tokenEstimate: number;
};

/**
 * Estimate tokens for an array of messages.
 */
export function estimateMessagesTokens(
  messages: Array<{ role: string; content?: unknown }>,
): number {
  let total = 0;
  for (const msg of messages) {
    const content =
      typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
    total += Math.ceil(content.length / 4);
  }
  return total;
}

/**
 * Summarize a chunk of conversation messages (L0 → L1).
 */
export async function summarizeChunk(params: {
  chunk: ChunkToSummarize;
  context: LayeredContext;
  config: HierarchicalMemoryConfig;
  summarization: SummarizationParams;
}): Promise<string> {
  const { chunk, context, config, summarization } = params;

  const messages = buildL1Messages({
    context,
    chunk: chunk.messages,
    targetTokens: config.summaryTargetTokens,
  });

  return callLlm({
    messages,
    maxTokens: config.summaryTargetTokens,
    model: summarization.model,
    provider: summarization.provider,
    apiKey: summarization.apiKey,
    signal: summarization.signal,
  });
}

/**
 * Merge L1 summaries into an L2 summary.
 */
export async function mergeL1ToL2(params: {
  summariesToMerge: string[];
  context: LayeredContext;
  config: HierarchicalMemoryConfig;
  summarization: SummarizationParams;
}): Promise<string> {
  const messages = buildL2Messages({
    context: params.context,
    summariesToMerge: params.summariesToMerge,
    targetTokens: params.config.summaryTargetTokens,
  });

  return callLlm({
    messages,
    maxTokens: params.config.summaryTargetTokens,
    model: params.summarization.model,
    provider: params.summarization.provider,
    apiKey: params.summarization.apiKey,
    signal: params.summarization.signal,
  });
}

/**
 * Merge L2 summaries into an L3 summary.
 */
export async function mergeL2ToL3(params: {
  summariesToMerge: string[];
  context: LayeredContext;
  config: HierarchicalMemoryConfig;
  summarization: SummarizationParams;
}): Promise<string> {
  const messages = buildL3Messages({
    context: params.context,
    summariesToMerge: params.summariesToMerge,
    targetTokens: params.config.summaryTargetTokens,
  });

  return callLlm({
    messages,
    maxTokens: params.config.summaryTargetTokens,
    model: params.summarization.model,
    provider: params.summarization.provider,
    apiKey: params.summarization.apiKey,
    signal: params.summarization.signal,
  });
}

/**
 * Call the LLM with a multi-turn message array.
 * No system prompt — the conversation structure itself establishes context.
 */
async function callLlm(params: {
  messages: ConversationMessage[];
  model: string;
  provider: string;
  apiKey: string;
  maxTokens: number;
  signal?: AbortSignal;
}): Promise<string> {
  const { completeSimple, getModel } = await import("@mariozechner/pi-ai");

  const model = getModel(params.provider, params.model);
  if (!model) {
    throw new Error(`Failed to resolve model: ${params.provider}/${params.model}`);
  }

  const res = await completeSimple(
    model,
    {
      // No system prompt — the Context Manager pattern handles framing
      messages: params.messages,
    },
    {
      apiKey: params.apiKey,
      maxTokens: params.maxTokens,
      signal: params.signal,
    },
  );

  const textContent = res.content.find(
    (c): c is { type: "text"; text: string } => c.type === "text",
  );
  return textContent?.text?.trim() ?? "";
}

/**
 * Determine the source level for a target level.
 */
export function getSourceLevel(targetLevel: SummaryLevel): "L0" | "L1" | "L2" {
  switch (targetLevel) {
    case "L1":
      return "L0";
    case "L2":
      return "L1";
    case "L3":
      return "L2";
  }
}

/**
 * Get the next level up from a given level.
 */
export function getNextLevel(level: SummaryLevel): SummaryLevel | null {
  switch (level) {
    case "L1":
      return "L2";
    case "L2":
      return "L3";
    case "L3":
      return null;
  }
}
