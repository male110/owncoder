/**
 * Execution prompt contract: keep the discipline short, explicit, and
 * evidence-first without reintroducing the old long routing essay.
 */
import { describe, expect, it } from "vitest";
import { formatCurrentTaskContext, formatIterationBudgetHint } from "./react-prompt.ts";
import type { TaskItem } from "../../plans.ts";

function makeTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: "n1",
    executionGuidance: "修改示例文件",
    status: "in_progress",
    dependsOn: [],
    retryCount: 0,
    maxRetries: 2,
    ...overrides,
  };
}

describe("任务上下文：短硬执行纪律", () => {
  it("注入精准任务、证据复用和停止条件", () => {
    const text = formatCurrentTaskContext(makeTask({
      executionGuidance: "请修改 packages/core/src/harness/loop/context.ts:46 的 freshReadGuidance",
    }));
    expect(text).toMatch(/Execution discipline \(mandatory\)/);
    expect(text).toMatch(/exact file\/range/i);
    expect(text).toMatch(/Follow up only for a specific blocker/i);
    expect(text).toMatch(/For requested changes, edit and verify/i);
    expect(text).toMatch(/read-only requests, report findings without editing/i);
    expect(text).toMatch(/fresh evidence/i);
    expect(text).toMatch(/You have no dedicated search tools of your own/i);
    expect(text).toMatch(/stop dispatching explorations/i);
  });

  it("明文要求把实现类工作留在执行器自己手上（正向表述，不含否定约束）", () => {
    const text = formatCurrentTaskContext(makeTask({
      executionGuidance: "修改 packages/core/src/harness/loop/context.ts:46 的 freshReadGuidance 并运行相关测试。",
    }));
    expect(text).toMatch(/Explore's deliverable is a research report only/i);
    expect(text).toMatch(/Keep all implementation work in your own context/i);
    expect(text).toMatch(/editing, rewriting, running, and verifying stay with you/i);
    expect(text).not.toMatch(/Never dispatch a brief that asks Explore to modify, rewrite, implement, run, or verify anything/i);
  });

  it.each([
    "分析 @EnumValue 与 @JsonValue 的项目使用规范并提供证据",
    "修复格式缺陷并报告根因、修改与验证结果",
  ])("多点报告不再被强制压成一句话：%s", (executionGuidance) => {
    const text = formatCurrentTaskContext(makeTask({ executionGuidance }));
    expect(text).not.toMatch(/report the result in one sentence/i);
    expect(text).toContain("stop calling tools");
    // 报告契约要求简洁地说明结果，且不声称未经验证的通过结果。
    expect(text).toContain("Reports are for people to read");
    expect(text).toContain("concise, plain language");
    expect(text).toContain("Format the reply as Markdown");
    expect(text).toContain("Reply in the language specified by the system");
    expect(text).toContain("Never claim that something passed unless it was verified");
    expect(text).not.toContain("Do not list changed files or symbols");
    expect(text).not.toContain("no pasting code or raw output");
    expect(text).toContain("unless the user explicitly requests a different format");
    // 旧证据/细节要求零残留。
    expect(text).not.toContain("natural handoff to a colleague");
    expect(text).not.toContain("`file:line` or one key command line");
    expect(text).not.toContain("verified (tests/typecheck/command) versus judgment");
    expect(text).not.toContain("reference them instead of pasting code or raw output");
    // 不再强制 Markdown 标题/空行分段等格式骨架。
    expect(text).not.toContain("Markdown headings (## / ###)");
    expect(text).not.toContain("short paragraphs separated by blank lines");
  });

  it("requires a detailed Explore brief and rejects broad delegation", () => {
    const text = formatCurrentTaskContext(makeTask({
      executionGuidance: "在已确认的 react-prompt.ts 中调整 Explore 任务描述，并验证提示词测试。",
    }));
    expect(text).toContain('Before dispatch_agent with agent_type="Explore"');
    expect(text).toContain("self-contained exploration brief");
    expect(text).toContain("confirmed file paths and classes/methods/fields or line ranges");
    expect(text).toContain("conclusions and their evidence");
    expect(text).toContain("the specific unknowns to resolve");
    expect(text).toContain("preferred entry points");
    expect(text).toContain("the limited call chains to trace");
    expect(text).toContain("areas and anchors that must not be read or explored again");
    expect(text).toContain("relevant boundaries and failure paths");
    expect(text).toContain("the file paths, symbols, and line ranges the Explore report must return");
    expect(text).toContain("If only a module-level entry is known");
    expect(text).toContain("if no repository evidence exists");
    expect(text).toContain("without guessing paths or method names");
    expect(text).toContain('Never send only broad requests such as "explore the relevant code"');
    expect(text).toContain("never ask Explore to relocate anchors already confirmed in history");
  });

  it("单一明确问题允许 3-5 行短 brief，复杂探索仍需完整 brief，锚点自动转发无需复述", () => {
    const text = formatCurrentTaskContext(makeTask());
    expect(text).toContain("a short 3-5 line brief is enough");
    expect(text).toContain("goal (what to answer) + known anchors (path:line, if any) + the question/expected output");
    expect(text).toContain("multi-file, cross-module or unclear-scope explorations still need the full brief");
    expect(text).toContain("forwarded to the subagent automatically");
    expect(text).toContain("need not restate all historical evidence");
  });

  it("先复用分解阶段历史，历史为空时不注入该引导", () => {
    const withHistory = formatCurrentTaskContext(makeTask({
      relevantHistory: "packages/core/src/example.ts 中的 updateTask 函数负责更新任务。",
    }));
    expect(withHistory).toContain("### Reusable history (from task decomposition)");
    expect(withHistory).toContain("Review and reuse this history before acting.");
    expect(withHistory).toContain("do not search for or re-explore them");
    expect(withHistory).toContain("Treat history as a lead, not verified fact");
    expect(withHistory).toContain("cite actual evidence in the result");
    expect(withHistory).toContain("packages/core/src/example.ts 中的 updateTask");

    const withoutHistory = formatCurrentTaskContext(makeTask());
    expect(withoutHistory).not.toContain("### Reusable history");
    expect(withoutHistory).not.toContain("Review and reuse this history");
  });

  it("仍携带任务字段（做什么），顺序为标题在前", () => {
    const task = makeTask({
      executionGuidance: "修改示例文件",
    });
    const text = formatCurrentTaskContext(task);
    expect(text).toMatch(/## \*\*Current Task/);
    expect(text).not.toContain("ID: n1");
    expect(text).not.toContain("Depends on:");
    expect(text).toMatch(/Execution guidance \(how to carry out this task\): 修改示例文件/);
    expect(text.indexOf("## **Current Task")).toBeLessThan(
      text.indexOf("Execution guidance (how to carry out this task): 修改示例文件"),
    );
  });

  it("要求动手前核对 brief 锚点：锚点错误时在任务内校准，且明确任务清单不可改", () => {
    const text = formatCurrentTaskContext(makeTask());
    expect(text).toContain("verify the brief's anchors");
    expect(text).toContain("the task list is append-only");
    expect(text).not.toContain("State the corrected anchors you actually used in the final report");
  });

  it("窄事实豁免仅限运行时/环境状态：文件内容/符号定位必须派发 Explore", () => {
    const text = formatCurrentTaskContext(makeTask());
    expect(text).toContain("narrow-fact exemption covers runtime/environment state only");
    expect(text).toContain("reading file contents or locating a symbol/definition/reference is never a narrow fact");
    expect(text).not.toContain("a targeted shell command is fine for confirming a narrow fact");
  });

  it("注入上游接力包（Upstream results），无接力时不注入该段", () => {
    const withRelay = formatCurrentTaskContext(
      makeTask({ dependsOn: ["t1"] }),
      false,
      "**Verified anchors**: src/a.ts L10-40\n**Changed files**: src/a.ts",
    );
    expect(withRelay).toContain("### Upstream results (verified; do not re-verify)");
    expect(withRelay).toContain("**Verified anchors**: src/a.ts L10-40");
    // 接力段位于 execution guidance 之前
    expect(withRelay.indexOf("Upstream results")).toBeLessThan(
      withRelay.indexOf("Execution guidance (how to carry out this task):"),
    );

    const withoutRelay = formatCurrentTaskContext(makeTask());
    expect(withoutRelay).not.toContain("Upstream results");
  });

  it("注入任务分解产出的用户约束与可复用历史", () => {
    const task = makeTask({
      userConstraints: ["只修改目标文件", "不得改动公共 API"],
      relevantHistory: "src/a.ts L10-40 已核实为唯一调用点。",
    });

    const text = formatCurrentTaskContext(task);
    expect(text).toContain("### Task constraints");
    expect(text).toContain("只修改目标文件");
    expect(text).toContain("### Reusable history");
    expect(text).toContain("src/a.ts L10-40 已核实为唯一调用点。");
    expect(text).toContain("Execution guidance (how to carry out this task): 修改示例文件");
  });

  it("迭代预算提示给出当前序号、上限与剩余次数，剩余 0 时改为强制收尾指令", () => {
    expect(formatIterationBudgetHint(1, 39)).toContain("当前第 1 次迭代，上限 39 次，剩余 38 次");
    expect(formatIterationBudgetHint(1, 39)).toContain("请据此安排工具调用预算");

    const last = formatIterationBudgetHint(39, 39);
    expect(last).toContain("当前第 39 次迭代，上限 39 次，剩余 0 次");
    // 最后一轮：强制收尾——不得再调用工具，必须直接输出最终计划/结论文本。
    expect(last).toContain("这是最后一次迭代");
    expect(last).toContain("不得再调用任何工具");
    expect(last).toContain("必须直接输出最终计划/结论文本");
    // 不再出现工具调用引导，且不与终态文案“已达到最大迭代限制”重复。
    expect(last).not.toContain("请据此安排工具调用预算");
    expect(last).not.toContain("已达到最大迭代限制");
    // 上限被调小到当前序号之后也按 0 兜底，不出现负数剩余
    expect(formatIterationBudgetHint(5, 3)).toContain("剩余 0 次");
    expect(formatIterationBudgetHint(5, 3)).toContain("不得再调用任何工具");
  });

  it("explore 模式：常规轮引导高效调研与 submit_report 出口，收尾区注入递进收口压力", () => {
    const normal = formatIterationBudgetHint(3, 40, "explore");
    expect(normal).toContain("当前第 3 次迭代，上限 40 次，剩余 37 次");
    expect(normal).toContain("submit_report");
    expect(normal).toContain("高效调研");
    expect(normal).not.toContain("核心改动与验证");

    const wrapUp = formatIterationBudgetHint(35, 40, "explore");
    expect(wrapUp).toContain("仅剩 5 次迭代");
    expect(wrapUp).toContain("停止进一步调研");
    expect(wrapUp).toContain("立即调用 submit_report");
    // 收口提示要求简洁总结（面向父级），不再强制四段顺序与原文摘录。
    expect(wrapUp).toContain("简洁调研总结");
    expect(wrapUp).not.toContain("file:line");
    expect(wrapUp).not.toContain("path:Lx-Ly");
    expect(wrapUp).not.toContain("原文摘录");
    expect(wrapUp).not.toContain("未确认缺口");

    // 最后一轮与 executor 共用强制收尾指令。
    expect(formatIterationBudgetHint(40, 40, "explore")).toContain("不得再调用任何工具");

    // executor 默认模式不受 explore 措辞影响。
    expect(formatIterationBudgetHint(20, 25)).toContain("请据此安排工具调用预算");
    expect(formatIterationBudgetHint(20, 25)).not.toContain("submit_report");
  });
});
