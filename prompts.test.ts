import { describe, expect, it } from "vitest";
import {
  formatMessagesForSummary,
  buildL1Messages,
  buildL2Messages,
  buildL3Messages,
  type LayeredContext,
} from "./prompts.js";

const emptyContext: LayeredContext = { l3: [], l2: [], l1: [], rawTail: [] };

describe("formatMessagesForSummary", () => {
  it("formats user and assistant messages", () => {
    const result = formatMessagesForSummary([
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi there!" },
    ]);
    expect(result).toContain("User: Hello");
    expect(result).toContain("Me: Hi there!");
  });

  it("skips toolResult by default", () => {
    const result = formatMessagesForSummary([
      { role: "toolResult", content: "result", toolName: "bash" },
    ]);
    expect(result).toBe("");
  });

  it("includes toolResult when option is set", () => {
    const result = formatMessagesForSummary(
      [{ role: "toolResult", content: "result", toolName: "bash" }],
      { includeToolResults: true },
    );
    expect(result).toContain("[bash: result]");
  });

  it("extracts text from content blocks array", () => {
    const result = formatMessagesForSummary([
      {
        role: "assistant",
        content: [
          { type: "text", text: "First part" },
          { type: "text", text: "Second part" },
        ],
      },
    ]);
    expect(result).toContain("First part");
    expect(result).toContain("Second part");
  });

  it("truncates long content", () => {
    const longContent = "x".repeat(3000);
    const result = formatMessagesForSummary([{ role: "user", content: longContent }]);
    expect(result).toContain("[truncated]");
    expect(result.length).toBeLessThan(longContent.length);
  });

  it("handles empty content", () => {
    const result = formatMessagesForSummary([{ role: "user", content: "" }]);
    expect(result).toContain("User: ");
  });

  it("handles null/undefined content", () => {
    const result = formatMessagesForSummary([{ role: "user" }]);
    expect(result).toBe("User: ");
  });

  it("handles unknown roles by skipping them", () => {
    const result = formatMessagesForSummary([
      { role: "system", content: "You are helpful" },
      { role: "user", content: "Hello" },
    ]);
    expect(result).not.toContain("system");
    expect(result).toContain("User: Hello");
  });

  it("marks error tool results", () => {
    const result = formatMessagesForSummary(
      [{ role: "toolResult", content: "Error!", toolName: "bash", isError: true }],
      { includeToolResults: true },
    );
    expect(result).toContain("[bash (error):");
  });
});

describe("buildL1Messages", () => {
  it("produces message array with Context Manager framing", () => {
    const messages = buildL1Messages({
      context: emptyContext,
      chunk: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there!" },
      ],
      targetTokens: 2000,
    });

    // No context → no loading CM. Structure: CM start + chunk turns + CM end
    expect(messages.length).toBe(4);
    // CM start (beginning memory formation)
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toContain("[Context Manager]");
    expect(messages[0].content).toContain("beginning to form");
    // Chunk turns
    expect(messages[1].role).toBe("user");
    expect(messages[1].content).toBe("Hello");
    expect(messages[2].role).toBe("assistant");
    expect(messages[2].content).toEqual([{ type: "text", text: "Hi there!" }]);
    // CM end (form the memory)
    expect(messages[3].role).toBe("user");
    expect(messages[3].content).toContain("[Context Manager]");
    expect(messages[3].content).toContain("2000 tokens");
  });

  it("includes prior memories as assistant messages before chunk", () => {
    const messages = buildL1Messages({
      context: {
        l3: ["Long-term memory"],
        l2: ["Medium-term memory"],
        l1: ["Recent memory"],
        rawTail: [{ role: "user", content: "Recent chat" }],
      },
      chunk: [{ role: "user", content: "Chunk message" }],
      targetTokens: 2000,
    });

    // Context Manager loading message (first, since we have context)
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toContain("[Context Manager]");
    // L3 as assistant with content blocks
    expect(messages[1].role).toBe("assistant");
    expect(messages[1].content).toEqual([{ type: "text", text: "Long-term memory" }]);
    // L2 as assistant
    expect(messages[2].role).toBe("assistant");
    expect(messages[2].content).toEqual([{ type: "text", text: "Medium-term memory" }]);
    // L1 as assistant
    expect(messages[3].role).toBe("assistant");
    expect(messages[3].content).toEqual([{ type: "text", text: "Recent memory" }]);
    // Raw tail as user turn
    expect(messages[4].role).toBe("user");
    expect(messages[4].content).toBe("Recent chat");
    // Then Context Manager + chunk + Context Manager
    expect(messages[5].content).toContain("[Context Manager]");
  });

  it("preserves order: L3 → L2 → L1 → rawTail → CM → chunk → CM", () => {
    const messages = buildL1Messages({
      context: {
        l3: ["L3"],
        l2: ["L2"],
        l1: ["L1"],
        rawTail: [{ role: "user", content: "tail" }],
      },
      chunk: [{ role: "user", content: "chunk" }],
      targetTokens: 2000,
    });

    const contents = messages.map((m) =>
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((b) => b.text).join("")
          : "",
    );
    const l3Idx = contents.findIndex((c) => c === "L3");
    const l2Idx = contents.findIndex((c) => c === "L2");
    const l1Idx = contents.findIndex((c) => c === "L1");
    const tailIdx = contents.findIndex((c) => c === "tail");
    const chunkIdx = contents.findIndex((c) => c === "chunk");

    expect(l3Idx).toBeLessThan(l2Idx);
    expect(l2Idx).toBeLessThan(l1Idx);
    expect(l1Idx).toBeLessThan(tailIdx);
    expect(tailIdx).toBeLessThan(chunkIdx);
  });
});

describe("buildL2Messages", () => {
  it("places merge batch as assistant messages after Context Manager", () => {
    const messages = buildL2Messages({
      context: emptyContext,
      summariesToMerge: ["Memory A", "Memory B"],
      targetTokens: 2000,
    });

    // No context → CM consolidation start + memories + CM end
    expect(messages.length).toBe(4);
    expect(messages[0].content).toContain("[Context Manager]");
    expect(messages[0].content).toContain("consolidation");
    expect(messages[1].role).toBe("assistant");
    expect(messages[1].content).toEqual([{ type: "text", text: "Memory A" }]);
    expect(messages[2].role).toBe("assistant");
    expect(messages[2].content).toEqual([{ type: "text", text: "Memory B" }]);
    expect(messages[3].content).toContain("[Context Manager]");
    expect(messages[3].content).toContain("consolidate");
  });
});

describe("buildL3Messages", () => {
  it("includes full context gradient with merge batch", () => {
    const messages = buildL3Messages({
      context: {
        l3: ["Existing L3"],
        l2: ["Recent L2"],
        l1: ["Recent L1"],
        rawTail: [{ role: "assistant", content: "latest" }],
      },
      summariesToMerge: ["L2 merge A", "L2 merge B"],
      targetTokens: 2000,
    });

    const roles = messages.map((m) => m.role);
    const contents = messages.map((m) =>
      typeof m.content === "string" ? m.content : "",
    );

    const textContents = messages.map((m) =>
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((b) => b.text).join("")
          : "",
    );

    // CM loading message first
    expect(roles[0]).toBe("user");
    expect(textContents[0]).toContain("[Context Manager]");
    // L3 as assistant
    expect(roles[1]).toBe("assistant");
    expect(textContents[1]).toBe("Existing L3");
    // L2
    expect(roles[2]).toBe("assistant");
    // L1
    expect(roles[3]).toBe("assistant");
    // Raw tail
    expect(roles[4]).toBe("assistant");
    expect(textContents[4]).toBe("latest");
    // Context Manager consolidation
    expect(textContents[5]).toContain("[Context Manager]");
    // Merge batch as assistant
    expect(textContents[6]).toBe("L2 merge A");
    expect(textContents[7]).toBe("L2 merge B");
  });
});
