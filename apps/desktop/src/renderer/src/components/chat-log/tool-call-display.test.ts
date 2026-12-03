import { describe, expect, it } from "vitest";
import { assistantDisplayContent, stripChiselPlanBlocks, stripToolCallBlocks } from "./tool-call-display";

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

const PLAN_OPEN = "<CHISEL_" + "PLAN>";
const PLAN_CLOSE = "</CHISEL_" + "PLAN>";
const planBlock = PLAN_OPEN + '{"candidates":[{"candidate_id":"A"}]}' + PLAN_CLOSE;

describe("stripChiselPlanBlocks", () => {
  it("removes a bare declaration together with its leading newlines", () => {
    expect(stripChiselPlanBlocks("正文说明\n\n" + planBlock)).toBe("正文说明");
  });

  it("removes multiple declarations while preserving surrounding text", () => {
    expect(stripChiselPlanBlocks("Before\n" + planBlock + "\nMiddle\n" + planBlock + "\nAfter"))
      .toBe("Before\nMiddle\nAfter");
  });

  it("preserves ordinary assistant text without declarations", () => {
    expect(stripChiselPlanBlocks("A normal answer with `code` and **markdown**.")).toBe("A normal answer with `code` and **markdown**.");
  });

  it("keeps a literal mention of the tag in completed text", () => {
    expect(stripChiselPlanBlocks("计划写在 " + PLAN_OPEN + " 标签里。")).toBe("计划写在 " + PLAN_OPEN + " 标签里。");
  });

  it("removes an unclosed declaration during streaming", () => {
    expect(stripChiselPlanBlocks("先看计划。\n" + PLAN_OPEN + '{"candidates":[{"candidate_id":"A"', { streaming: true })).toBe("先看计划。");
  });

  it("removes closed declarations and the unclosed tail together during streaming", () => {
    expect(stripChiselPlanBlocks(planBlock + "\n说明\n" + PLAN_OPEN + '{"cand', { streaming: true })).toBe("\n说明");
  });
});

describe("assistantDisplayContent", () => {
  it("strips tool call and plan blocks for display", () => {
    expect(assistantDisplayContent("Before " + block + "\n" + planBlock + "\nAfter")).toBe("Before \nAfter");
  });

  it("strips an unclosed plan block in streaming text", () => {
    expect(assistantDisplayContent("计划。\n" + PLAN_OPEN + '{"candidates":[', { streaming: true })).toBe("计划。");
  });
});
