import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@owncoder/llm";
import type { BuildContextArgs } from "./context.ts";

vi.mock("../tools/shared.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/shared.ts")>()),
  IS_WINDOWS: true,
  PLATFORM: "win32",
  OS_RELEASE: "10.0.26200",
}));

import { buildInitialContext } from "./context.ts";
import { limitProjectInformation, PROJECT_INFORMATION_MAX_CHARS, PROJECT_INFORMATION_TRUNCATED_MARK } from "./project-information.ts";

describe("平台和项目上下文", () => {
  it("未超限时保持项目资料原样，超限时附加截断标记", () => {
    const unchanged = "项目资料";
    expect(limitProjectInformation(unchanged)).toBe(unchanged);

    const oversized = "x".repeat(PROJECT_INFORMATION_MAX_CHARS + 1);
    const result = limitProjectInformation(oversized);
    expect(result.length).toBe(PROJECT_INFORMATION_MAX_CHARS);
    expect(result.endsWith(PROJECT_INFORMATION_TRUNCATED_MARK)).toBe(true);
  });

  it("生成 Windows 平台信息和独立项目上下文", async () => {
    const messages: ChatMessage[] = [];
    const args = {
      opts: {
        workspaceRoot: process.cwd(),
        userMessage: "hello",
        mode: "agent",
        history: [],
        projectInformationSnapshot: { status: "available", text: "small project snapshot" },
        disableKnowledgeGraph: true,
        index: { status: () => ({ root: "E:\\owncoder", fileCount: 490, tagCount: 4232 }) },
        workflow: { context: { contextWindow: 128000, inputRatio: 80, segments: { historyRatio: 50, toolResultRatio: 40, techStackRatio: 10 } } },
      },
      memory: { getKnowledgeContext: () => "", getShortTermContext: () => "" },
      budgets: { total: 128000, system: 20000, plan: 20000, files: 20000, map: 20000 },
      systemPrompt: "",
      contextNode: { params: { contextSelection: false, injectAnchors: false } },
      messages,
    } as unknown as BuildContextArgs;
    await buildInitialContext(args);
    const platform = messages.find((m) => typeof m.content === "string" && m.content.includes("<platform_info>"))?.content as string;
    const project = messages.find((m) => typeof m.content === "string" && m.content.includes("<project_context>"))?.content as string;
    expect(platform).toContain("- OS: Windows (win32)\n- Release: 10.0.26200\n- Path separator: `\\`");
    expect(platform).toContain("The current runtime environment is Windows. **Terminal commands are executed with PowerShell semantics; please use PowerShell syntax.**");
    expect(platform).not.toContain("run_script");
    // 工具选择规则已提升到内置系统提示词，不再作为项目上下文片段重复注入。
    expect(platform).not.toContain("## Tool selection");
    expect(project ?? "").not.toContain("## Tool selection");
    expect(project ?? "").not.toContain("Call a single `grep`, `glob`, or `read_file` directly as a top-level tool call");
    expect(project).toContain("## Project Tech Stack");
    expect(project).toContain("## Project Size");
    expect(messages.some((m) => m.content === "small project snapshot")).toBe(true);
  });
});
