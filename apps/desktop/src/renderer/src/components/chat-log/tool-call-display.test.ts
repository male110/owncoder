import { describe, expect, it } from "vitest";
import { stripToolCallBlocks } from "./tool-call-display";

const OPEN = "<tool_call>";
const CLOSE = "</tool_" + "call>";
const block = OPEN + '{"name":"search"}' + CLOSE;

describe("stripToolCallBlocks", () => {
  it("removes a standalone tool call block", () => {
    expect(stripToolCallBlocks(block)).toBe("");
  });

  it("removes tool calls while preserving surrounding assistant text", () => {
    expect(stripToolCallBlocks("Before " + block + " After")).toBe("Before  After");
  });

  it("preserves ordinary assistant text", () => {
    expect(stripToolCallBlocks("A normal answer.")).toBe("A normal answer.");
  });
});
