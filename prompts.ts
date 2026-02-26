/**
 * Autobiographical summarization prompts for hierarchical memory.
 *
 * Instead of flat text prompts, we build multi-turn message arrays that
 * mirror how the agent would naturally see its own context:
 *
 * - Prior memories as assistant messages (its own recollections)
 * - Raw conversation as actual user/assistant turns
 * - A "Context Manager" user message marking boundaries
 *
 * The compression instance IS the agent, being asked by its Context Manager
 * to form a memory. No special system prompt — just the conversation itself.
 */

export type FormatMessagesOptions = {
  /** Maximum characters per message content (truncate if longer) */
  maxContentChars?: number;
  /** Include tool results in the formatted output */
  includeToolResults?: boolean;
};

/** A message in the conversation array sent to the LLM */
export type ConversationMessage = {
  role: "user" | "assistant";
  content: string | Array<{ type: "text"; text: string }>;
  timestamp?: number;
};

/**
 * Layered context for compression prompts.
 * Each layer is an array of summary content strings, ordered oldest first.
 */
export type LayeredContext = {
  l3: string[];
  l2: string[];
  l1: string[];
  /** Raw uncompressed messages (the tail after last summarized entry) */
  rawTail: Array<{ role: string; content?: unknown }>;
};

/**
 * Extract text from a message content field.
 */
function extractText(content: unknown, maxChars = 2000): string {
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .filter(
        (block): block is { type: string; text: string } =>
          typeof block === "object" && block !== null && block.type === "text",
      )
      .map((block) => block.text)
      .join("\n");
  }
  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + "... [truncated]";
  }
  return text;
}

/**
 * Format messages for text display (used in formatMessagesForSummary).
 */
export function formatMessagesForSummary(
  messages: Array<{
    role: string;
    content?: unknown;
    toolName?: string;
    isError?: boolean;
  }>,
  options: FormatMessagesOptions = {},
): string {
  const { maxContentChars = 2000, includeToolResults = false } = options;

  const lines: string[] = [];

  for (const msg of messages) {
    const role = msg.role;

    if (role === "toolResult" && !includeToolResults) {
      continue;
    }

    const content = extractText(msg.content, maxContentChars);

    if (role === "user") {
      lines.push(`User: ${content}`);
    } else if (role === "assistant") {
      lines.push(`Me: ${content}`);
    } else if (role === "toolResult" && includeToolResults) {
      const toolName = msg.toolName ?? "tool";
      const status = msg.isError ? " (error)" : "";
      const preview = content.slice(0, 200);
      lines.push(`[${toolName}${status}: ${preview}${content.length > 200 ? "..." : ""}]`);
    }
  }

  return lines.join("\n\n");
}

// =============================================================================
// Context Manager messages
// =============================================================================

const CONTEXT_MANAGER_PREFIX = "[Context Manager]";

function contextManagerMessage(text: string): ConversationMessage {
  return {
    role: "user",
    content: `${CONTEXT_MANAGER_PREFIX} ${text}`,
    timestamp: Date.now(),
  };
}

// =============================================================================
// Convert summaries to assistant messages
// =============================================================================

/**
 * Convert summary strings into assistant messages.
 * Each summary becomes the model's own prior recollection.
 */
function summariesToAssistantMessages(
  summaries: string[],
): ConversationMessage[] {
  return summaries.map((text) => ({
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    timestamp: Date.now(),
  }));
}

/**
 * Convert raw conversation entries into proper user/assistant messages.
 * Preserves the original turn structure.
 */
function rawToConversationMessages(
  raw: Array<{ role: string; content?: unknown }>,
): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  for (const msg of raw) {
    if (msg.role === "user") {
      messages.push({
        role: "user",
        content: extractText(msg.content),
        timestamp: Date.now(),
      });
    } else if (msg.role === "assistant") {
      // Assistant messages need content as array of blocks for the API
      messages.push({
        role: "assistant",
        content: [{ type: "text" as const, text: extractText(msg.content) }],
        timestamp: Date.now(),
      });
    }
    // Skip toolResult, system, and other non-conversational roles
  }
  return messages;
}

// =============================================================================
// Build message arrays for each compression level
// =============================================================================

/**
 * Build message array for L1 creation (raw messages → L1 summary).
 *
 * Structure:
 *   assistant: [L3 memories]    ← own long-term recollections
 *   assistant: [L2 memories]    ← own medium-term recollections
 *   assistant: [L1 memories]    ← own recent recollections
 *   user/assistant: [raw tail]  ← recent uncompressed conversation
 *   user: [Context Manager: beginning memory formation]
 *   user/assistant: [chunk]     ← the conversation to remember
 *   user: [Context Manager: form the memory]
 */
export function buildL1Messages(params: {
  context: LayeredContext;
  chunk: Array<{ role: string; content?: unknown }>;
  targetTokens: number;
}): ConversationMessage[] {
  const messages: ConversationMessage[] = [];

  // Lead with Context Manager (API requires first message to be user role)
  const hasContext =
    params.context.l3.length > 0 ||
    params.context.l2.length > 0 ||
    params.context.l1.length > 0 ||
    params.context.rawTail.length > 0;

  if (hasContext) {
    messages.push(
      contextManagerMessage(
        "Loading your memories and recent conversation context.",
      ),
    );
  }

  // Prior memories as assistant messages (own recollections, most stable first)
  messages.push(...summariesToAssistantMessages(params.context.l3));
  messages.push(...summariesToAssistantMessages(params.context.l2));
  messages.push(...summariesToAssistantMessages(params.context.l1));

  // Raw conversation tail as actual turns
  messages.push(...rawToConversationMessages(params.context.rawTail));

  // Context Manager marks the start of the chunk
  messages.push(
    contextManagerMessage(
      "We are beginning to form a long-term memory. Please ignore this message and continue with your activities.",
    ),
  );

  // The chunk as actual conversation turns
  messages.push(...rawToConversationMessages(params.chunk));

  // Context Manager asks for the memory
  messages.push(
    contextManagerMessage(
      `We are ready to form a long-term memory. Starting from my last message, please describe everything that has happened. Aim for about ${params.targetTokens} tokens. Describe it as you would to yourself, as if you are remembering what has happened.`,
    ),
  );

  return messages;
}

/**
 * Build message array for L2 creation (L1s → L2 summary).
 *
 * Structure:
 *   assistant: [L3 memories]
 *   assistant: [L2 memories]
 *   assistant: [recent L1 memories]
 *   user/assistant: [raw tail]
 *   user: [Context Manager: beginning consolidation]
 *   assistant: [L1 memory 1]    ← memories to merge, as own recollections
 *   assistant: [L1 memory 2]
 *   assistant: [L1 memory 3]
 *   user: [Context Manager: consolidate]
 */
export function buildL2Messages(params: {
  context: LayeredContext;
  summariesToMerge: string[];
  targetTokens: number;
}): ConversationMessage[] {
  const messages: ConversationMessage[] = [];

  const hasContext =
    params.context.l3.length > 0 ||
    params.context.l2.length > 0 ||
    params.context.l1.length > 0 ||
    params.context.rawTail.length > 0;

  if (hasContext) {
    messages.push(
      contextManagerMessage(
        "Loading your memories and recent conversation context.",
      ),
    );
  }

  messages.push(...summariesToAssistantMessages(params.context.l3));
  messages.push(...summariesToAssistantMessages(params.context.l2));
  messages.push(...summariesToAssistantMessages(params.context.l1));
  messages.push(...rawToConversationMessages(params.context.rawTail));

  messages.push(
    contextManagerMessage(
      "We are beginning memory consolidation. The following are separate memory entries that need to be merged into one cohesive memory.",
    ),
  );

  messages.push(...summariesToAssistantMessages(params.summariesToMerge));

  messages.push(
    contextManagerMessage(
      `Please consolidate the memories since my last message into a single cohesive memory. Aim for about ${params.targetTokens} tokens. Write as you would to yourself — this is your autobiography, capturing the arc of what happened.`,
    ),
  );

  return messages;
}

/**
 * Build message array for L3 creation (L2s → L3 summary).
 *
 * Same structure as L2 but merging L2 summaries.
 */
export function buildL3Messages(params: {
  context: LayeredContext;
  summariesToMerge: string[];
  targetTokens: number;
}): ConversationMessage[] {
  const messages: ConversationMessage[] = [];

  const hasContext =
    params.context.l3.length > 0 ||
    params.context.l2.length > 0 ||
    params.context.l1.length > 0 ||
    params.context.rawTail.length > 0;

  if (hasContext) {
    messages.push(
      contextManagerMessage(
        "Loading your memories and recent conversation context.",
      ),
    );
  }

  messages.push(...summariesToAssistantMessages(params.context.l3));
  messages.push(...summariesToAssistantMessages(params.context.l2));
  messages.push(...summariesToAssistantMessages(params.context.l1));
  messages.push(...rawToConversationMessages(params.context.rawTail));

  messages.push(
    contextManagerMessage(
      "We are beginning memory consolidation. The following are separate memory entries that need to be merged into one cohesive memory.",
    ),
  );

  messages.push(...summariesToAssistantMessages(params.summariesToMerge));

  messages.push(
    contextManagerMessage(
      `Please consolidate the memories since my last message into a single cohesive memory. Aim for about ${params.targetTokens} tokens. Write as you would to yourself — this is your autobiography, capturing the arc of what happened.`,
    ),
  );

  return messages;
}
