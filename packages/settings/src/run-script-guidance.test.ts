import { describe, expect, it } from "vitest";
import { BUILTIN_AGENT_PROMPT, BUILTIN_SPEC_PROMPT } from "./builtin-prompts.js";
import { BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT, BUILTIN_TASK_DECOMPOSE_PROMPT } from "./task-decompose-prompt.js";

// run_script 的工具选择规则已从项目上下文片段提升到内置系统提示词（spec/agent）：
// 单次 grep/glob/read_file 直接作为顶层工具调用，run_script 只用于实质过滤/聚合/解析/交叉比对
// 或编排多次工具调用；嵌套 tools.call 额外消耗嵌套调用预算。此处锁住该规则存在且不再回潮。
describe("Agent evidence-first discipline", () => {
  it("uses short deterministic rules instead of exploration prose", () => {
    expect(BUILTIN_AGENT_PROMPT).toContain("## Minimal Reading Discipline");
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Act first/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/conclude exploration/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Reuse existing context/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Analyze based on it instead of re-reading/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Treat tool responses as confirmation of edits/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/you do not need to read the file again to verify your change/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/follow the existing style, idioms and conventions of the current codebase/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/single responsibility/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Prefer reusing existing code or mature third-party solutions/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/unless explicitly requested by the user/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/reuse only when the existing logic and semantics genuinely fit/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Do not contort the implementation to force reuse/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/concise, clear comments/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/For Map types, document what keys and values each represent/i);
    // 精简后不得回潮成冗长的探索散文
    expect(BUILTIN_AGENT_PROMPT).not.toMatch(/at most ~3 exploratory tool calls/i);
    expect(BUILTIN_AGENT_PROMPT).not.toContain("## Evidence-first execution discipline");
    expect(BUILTIN_AGENT_PROMPT).not.toContain("## Output format (Markdown)");
  });

  it("delegates exploration to Explore subagents instead of inline search tools", () => {
    // 探索路由契约：executor 没有专用搜索工具，调研默认走 dispatch_agent，bash 用于执行与验证。
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Exploration routing/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/no dedicated search tools of your own/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/dispatch_agent/);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/bash is for execution and verification/i);
    // 窄事实豁免仅限运行时/环境状态；文件内容/符号定位必须派发 Explore，旧的无限制豁免不得回潮。
    expect(BUILTIN_AGENT_PROMPT).toMatch(/narrow-fact exemption covers \*\*runtime\/environment state only\*\*/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Reading file contents or locating a symbol\/definition\/reference is \*\*never\*\* a narrow fact/i);
    expect(BUILTIN_AGENT_PROMPT).not.toContain("legitimate way to confirm a narrow fact when it is faster than a dispatch");
    // 单一交付的调研/审查只发一个综合 Explore 简报，不得为并行而拆分。
    expect(BUILTIN_AGENT_PROMPT).toMatch(/One assignment, one dispatch/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/do not split a single assignment merely for parallel execution/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/as the default, submitted as a self-contained brief/);
    // 报告即证据：Explore 报告确认的路径/符号/行号足以直接动手，不重读、不二次派发复核。
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Explore reports serve as authoritative evidence/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/sufficient to proceed; there is no need to re-read files/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Do not dispatch a second Explore to verify facts already established/i);
    // 顺序依赖的后续派发：先前 Explore 报告的锚点蒸馏进新简报作为背景上下文；
    // 只传浓缩要点，不逐字转发报告，也不走 relevantHistory 参数。
    expect(BUILTIN_AGENT_PROMPT).toMatch(/distill the confirmed paths, symbols and conclusions from that report into background context/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Pass only condensed takeaways; do not paste the full report verbatim/i);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/do not place it in the relevantHistory parameter/i);
    // 续接优先：报告尾注里的 agent id 用于 continueAgentId 续接，保留完整上下文。
    expect(BUILTIN_AGENT_PROMPT).toMatch(/continueAgentId/);
    expect(BUILTIN_AGENT_PROMPT).toMatch(/Dispatch again with that ID as `continueAgentId`/i);
    // 内联搜索教学不得回潮（read_outline/grep/glob 直调规则已被删除）
    expect(BUILTIN_AGENT_PROMPT).not.toMatch(/read_outline/i);
    expect(BUILTIN_AGENT_PROMPT).not.toContain("Call a single `grep`, `glob`, or `read_file` directly as a top-level tool call");
  });
});

for (const [mode, prompt] of [["agent", BUILTIN_AGENT_PROMPT], ["spec", BUILTIN_SPEC_PROMPT]] as const) {
  describe(`${mode} run_script guidance`, () => {
    it("carries the promoted tool-selection rule", () => {
      if (mode === "spec") {
        // spec 模式保留内联搜索：直调规则与嵌套预算说明只锁 spec 侧。
        expect(prompt).toContain("Call a single `grep`, `glob`, or `read_file` directly as a top-level tool call");
        expect(prompt).toMatch(/Use `run_script` when JavaScript will materially filter, aggregate, parse, or cross-match/);
        expect(prompt).toMatch(/consumes a nested-call budget/);
      } else {
        // agent 侧无内联搜索：run_script 用于过滤/聚合/解析/交叉核对与编排多次调用。
        expect(prompt).toMatch(/Use `run_script` when JavaScript is needed to filter, aggregate, parse, cross-check tool results/);
      }
      expect(prompt).not.toContain("Investigation Routing");
      expect(prompt).not.toContain("Investigation Strategy");
      expect(prompt).not.toContain("RUN_SCRIPT_EXAMPLES");
    });
  });
}

describe("spec-mode design research", () => {
  it("uses read-only evidence and never mentions Planner", () => {
    expect(BUILTIN_SPEC_PROMPT).toContain("read-only tools or Explore");
    expect(BUILTIN_SPEC_PROMPT).toContain("crosses modules or workflow boundaries");
    expect(BUILTIN_SPEC_PROMPT).toContain("source code never modified");
    // Planner 派发/计划审批文案已删除，不得回潮。
    expect(BUILTIN_SPEC_PROMPT).not.toMatch(/planner/i);
  });
});

describe("task-decompose has no Planner dispatch", () => {
  it("keeps the task JSON contract without any Planner wording", () => {
    // Planner 入口/分类/few-shot 派发示例已整体删除；分解提示词只输出任务 JSON。
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).not.toMatch(/planner/i);
    expect(BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT).not.toMatch(/planner/i);
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("# Output requirements");
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain('"tasks"');
  });
});

describe("dedicated spec task decomposition", () => {
  it("uses the Agent JSON fields but prohibits code implementation", () => {
    expect(BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT).toContain("# Output requirements");
    expect(BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT).toContain('"relevantHistory"');
    expect(BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT).toContain("never create implementation tasks that edit source code");
    expect(BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT).toContain("The shared prompt's code-change rules apply only to Agent mode");
    expect(BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT).toContain("Base the design on the saved requirements and the task list on the saved design");
    expect(BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT).toContain("then pause for review");
    expect(BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT).toContain("全部执行");
  });
});

describe("task-decompose run_script guidance", () => {
  it("no longer steers task executors toward run_script", () => {
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).not.toContain("run_script");
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).not.toContain("RUN_SCRIPT_EXAMPLES");
  });

  it("keeps code exploration guidance tool-agnostic and free of shell commands", () => {
    // 旧的命令式探索教学（rg --files、先在仓库根目录…）已删；执行指引只保留
    // 行动原则（具备实施条件就修改），不再绑定具体命令。
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toMatch(/edit as soon as the target, required rules and key dependencies are clear/);
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).not.toContain("rg --files");
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).not.toContain("先在仓库根目录");
  });
});

describe("task-decompose executionGuidance brief", () => {
  it("keeps research inside implementation and respects read-only requests", () => {
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("necessary lookup, edits and verification");
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("Never substitute research-only tasks");
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("Only investigate a specific blocker");
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toMatch(/analysis-only.*do not plan edits/);
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("never reschedule completed research");
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("read-only scope do not bind");
  });

  it("keeps tasks inside the intent and forbids invented files", () => {
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("every task must serve that intent, and anything outside the intent must not become a task");
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("Do not invent files or symbols that do not appear in context");
  });

  it("does not re-explore anchors already established in the brief or history", () => {
    // relevantHistory 侧的配合：转发给子代理的已确认锚点标记为背景、禁止重定位。
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("explicitly marked as task-decomposition background rather than current instructions");
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("tell the subagent not to re-read or relocate already confirmed anchors");
  });

  it("keeps task splitting deliverable-oriented", () => {
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("never return an empty `tasks` array");
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("Do not split the internal steps of completing one task into separate tasks");
  });

  it("still shows a confirmed-anchor task example", () => {
    expect(BUILTIN_TASK_DECOMPOSE_PROMPT).toContain("Confirmed anchors: packages/core/src/harness/loop/react-forced-report.ts");
  });
});
