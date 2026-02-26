# Hierarchical Memory Compression — Requirements

## Core Principle

Each compression instance sees the full memory hierarchy as a non-redundant gradient: distant past compressed, recent past detailed, present raw. No information appears twice — if a summary's constituents are shown expanded below, the summary itself is omitted.

The compression instance IS the agent. It receives a multi-turn conversation where its own prior memories appear as assistant messages it "said," raw conversation appears as actual user/assistant turns, and a Context Manager marks boundaries. No special system prompt — the conversation structure itself establishes voice and context.

## Multi-turn Context Manager Pattern

Instead of flat text prompts, compression instances receive multi-turn message arrays that mirror how the agent naturally sees its own context:

- **Prior memories** → `assistant` messages (the model's own recollections)
- **Raw conversation** → actual `user`/`assistant` turns preserving the original structure
- **Chunk boundaries** → `[Context Manager]` user messages marking where memory formation begins

There is **no system prompt**. The conversation structure establishes the model's voice.

### Critical Implementation Details

- **Assistant messages must use content blocks**: `[{type:"text", text:...}]` not plain strings. The Anthropic API's `transformMessages` calls `.flatMap()` on assistant `content`, which silently fails on strings and returns empty responses.
- **First message must be `user` role**: API requirement. When prior memories exist, a Context Manager "Loading your memories" message comes first.
- **No system prompt**: The same model that runs the agent runs the compression. The Context Manager framing is sufficient.

## Context Construction

### L1 Creation (raw messages → L1 summary)

The message array, top to bottom:

1. `user`: **[Context Manager]** "Loading your memories and recent conversation context."
2. `assistant`: **L3 summaries** — excluding any L3 whose constituent L2s appear in (3)
3. `assistant`: **L2 summaries** — excluding any L2 whose constituent L1s appear in (4)
4. `assistant`: **L1 summaries** — excluding any L1 whose raw messages appear in (5) or (6)
5. `user`/`assistant` turns: **Uncompressed tail** — raw messages from the active session
6. `user`: **[Context Manager]** "We are beginning to form a long-term memory. Please ignore this message and continue with your activities."
7. `user`/`assistant` turns: **The chunk being compressed** — the raw messages to summarize
8. `user`: **[Context Manager]** "We are ready to form a long-term memory. Starting from my last message, please describe everything that has happened. Aim for about 2000 tokens. Describe it as you would to yourself, as if you are remembering what has happened."

The model sees the same layered context the agent would: its own compressed memories at the top, increasingly detailed recent context in the middle, raw conversation at the bottom. The Context Manager asks it to form a memory of what just happened.

### L2 Creation (6 L1s → L2 summary)

1. `user`: **[Context Manager]** "Loading your memories and recent conversation context."
2. `assistant`: **L3 summaries** — excluding any L3 whose constituent L2s appear in (3)
3. `assistant`: **L2 summaries** — excluding any L2 whose constituent L1s appear in (4) or (6)
4. `assistant`: **Recent L1 summaries** — L1s that are NOT being merged
5. `user`/`assistant` turns: **Uncompressed tail** — raw messages from the active session
6. `user`: **[Context Manager]** "We are beginning memory consolidation. The following are separate memory entries that need to be merged into one cohesive memory."
7. `assistant`: **The L1s being merged** — each as a separate assistant message (the model's own memories)
8. `user`: **[Context Manager]** "Please consolidate the memories since my last message into a single cohesive memory. Aim for about 2000 tokens. Write as you would to yourself — this is your autobiography, capturing the arc of what happened."

### L3 Creation (6 L2s → L3 summary)

1. `user`: **[Context Manager]** "Loading your memories and recent conversation context."
2. `assistant`: **Existing L3 summaries** — excluding any L3 whose constituent L2s appear in (3) or (7)
3. `assistant`: **Recent L2 summaries** — L2s not being merged
4. `assistant`: **Recent L1 summaries** — L1s after the merge batch
5. `user`/`assistant` turns: **Uncompressed tail** — raw messages from the active session
6. `user`: **[Context Manager]** "We are beginning memory consolidation..."
7. `assistant`: **The L2s being merged** — each as a separate assistant message
8. `user`: **[Context Manager]** "Please consolidate the memories..."

### Anti-Redundancy Rule

At every level: if ALL of a summary's children are shown expanded in a lower layer, that summary is excluded. This prevents the model from seeing the same information at two compression levels, which causes re-narration and redundancy in the output.

Example: If an L2 was made by merging L1s 0001-0006, and all six of those L1s appear in the L1 layer, the L2 is excluded. But if only some of its source L1s are visible, the L2 is kept (it contains information from the non-visible L1s).

## Prompt Cache Strategy

The message array is structured so that stable context appears first (prefix) and the changing chunk appears last:

- **L1 backfill**: L3+L2+L1 context messages are nearly identical between consecutive chunks. Only the raw chunk at the bottom changes. The entire upper portion is a cacheable prefix.
- **L2 backfill**: L3+L2 context is stable across multiple L2 merges. Cache the top layers.
- **L3 backfill**: Less cacheable since each merge adds a new L3, but L2+L1+tail below provides some prefix stability.

Processing order is always **chronological** (oldest first). This ensures the upper memory layers only grow during a single worker run — they never shrink or change — maximizing cache hits across the run.

## Default Configuration

| Parameter | Default | Description |
|---|---|---|
| `chunkTokens` | 6000 | Minimum tokens in a raw chunk before L1 summarization |
| `summaryTargetTokens` | 2000 | Target token count for each summary output |
| `mergeThreshold` | 6 | Number of summaries at a level before merging to next |
| `pruningBoundaryTokens` | 30000 | Messages must be this far behind conversation head to be eligible (active session only; 0 for completed sessions) |
| `workerInterval` | 5m | How often the background worker runs |
| `maxLevels` | 3 | Maximum summary levels (L1, L2, L3) |

## Multi-Session Processing

The worker iterates all session JSONL files in chronological order (oldest first). Per-session progress is tracked in `index.sessionProgress[sessionId]`.

- **Completed sessions** (not the active session): pruning boundary is 0 — all messages are eligible for summarization.
- **Active session**: pruning boundary applies — recent messages within the boundary are protected from summarization.

## Merge Loop

After all sessions are processed, the worker runs merges in a loop until no more merges are possible at any level. This ensures a single worker run can fully compact a large backfill (e.g., 200 L1s → 33 L2s → 5 L3s) rather than requiring one merge per run.

## Memory Injection

Active (unmerged) summaries are injected into the conversation as an assistant-role message via the `before_agent_start` hook's `injectMessages` field. The injected message must include:

- `role: "assistant"`
- `content: [{type: "text", text: memorySection}]` (content blocks, not plain string)
- `provider`, `model`, `api`, `usage` (with all fields including `totalTokens`), `stopReason` — required to prevent downstream `totalTokens` crashes

The formatted memory section contains: L3 (long-term memory), L2 (earlier context), L1 (recent memory), structured with headers and separators.

## Known Deployment Issues

- **Config chicken-and-egg**: OpenClaw validates plugin config before plugin install. Remove config entries, install plugin, restore config.
- **Stale lock files**: If the gateway process is killed while the worker is running, the `.worker.lock` file persists. It has a 10-minute staleness check, but can be manually deleted to unblock.
- **npm module resolution**: When running from a pnpm workspace (dev fork), the plugin's `node_modules` may not resolve `@mariozechner/pi-ai`. Run `npm install @mariozechner/pi-ai` explicitly in the extension directory.
- **`injectMessages` requires core PR #11732**: The `before_agent_start` hook's `injectMessages` field is not in upstream OpenClaw yet. Until merged, the gateway must run from our fork (`feature/plugin-inject-messages` branch).
