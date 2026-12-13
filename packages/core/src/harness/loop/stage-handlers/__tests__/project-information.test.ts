import { describe, expect, it } from "vitest";
import { BUILTIN_WORKFLOW } from "@owncoder/settings";
import { contextBudgets } from "../../../budget.ts";
import { buildDecomposeContext } from "../decompose-context.ts";
import type { AgentLoopOpts } from "../../types.ts";
import {
  limitProjectInformation,
  PROJECT_INFORMATION_MAX_CHARS,
  PROJECT_INFORMATION_TRUNCATED_MARK,
} from "../../project-information.ts";

const budgets = { ...contextBudgets(BUILTIN_WORKFLOW), total: 16000 };

function opts(text: string): AgentLoopOpts {
  return {
    sessionId: "test-session",
    mode: "agent",
    workspaceRoot: process.cwd(),
    workflow: BUILTIN_WORKFLOW,
    index: {} as AgentLoopOpts["index"],
    history: [],
    userMessage: "继续",
    llmApiKey: "test-key",
    projectInformationSnapshot: { status: "available", text, visibleIndex: [], omitted: false },
  };
}

describe("项目资料大小限制", () => {
  it("未超限时保持原文，超限时保留截断标记", () => {
    const unchanged = "项目资料";
    expect(limitProjectInformation(unchanged)).toBe(unchanged);

    const result = limitProjectInformation("x".repeat(PROJECT_INFORMATION_MAX_CHARS + 1));
    expect(result.length).toBe(PROJECT_INFORMATION_MAX_CHARS);
    expect(result.endsWith(PROJECT_INFORMATION_TRUNCATED_MARK)).toBe(true);
  });

  it("任务分解上下文注入限幅后的项目资料", async () => {
    const result = await buildDecomposeContext(opts("P".repeat(PROJECT_INFORMATION_MAX_CHARS + 1)), budgets);
    expect(result).toContain("P".repeat(PROJECT_INFORMATION_MAX_CHARS - PROJECT_INFORMATION_TRUNCATED_MARK.length));
    expect(result).toContain(PROJECT_INFORMATION_TRUNCATED_MARK);
  });
});
