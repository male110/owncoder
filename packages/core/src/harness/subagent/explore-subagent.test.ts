import assert from "node:assert/strict";
import { test } from "vitest";
import { allEnhancedTools, READONLY_TOOLS } from "../enhanced-tools.ts";
import { buildExploreSubagentPrompt, EXPLORE_SUBAGENT_ALLOWED_TOOLS } from "./explore-subagent.ts";

test("Explore prompt: 保留只读职责并聚焦当前阻塞的最小未知点", () => {
  const prompt = buildExploreSubagentPrompt();
  // 保留：角色定义、只读约束、工具能力文档、报告契约。
  for (const text of [
    "You are OwnCoder Explore",
    "READ-ONLY MODE",
    "One principle: answer only the concrete unknown",
    "current implementation or verification",
    "Reuse confirmed, still-valid files, symbols, rules, and findings directly",
    "unless evidence conflicts, is stale, or leaves a specific blocker unresolved",
    "Do not continue for report completeness",
    "read_outline` / `read_symbol`",
    "Use symbol or semantic search only when a specific unresolved question calls for it",
    "do not use `repo_map`, `graph_search`, or `project_deps` for broad context gathering",
    "run_script` lets you program it",
    "workspace-relative file paths and line numbers",
  ]) {
    assert.ok(prompt.includes(text), text);
  }
  // 已删：命令搜索教学（grep/find/ls 通过 run_script/bash 执行的引导）、
  // 阅读纪律块、工作流程套路、广度档位引导、复用指令。
  for (const removed of [
    "grep -rnE --exclude-dir=node_modules 'pattern' .",
    "find . -name 'x'",
    "child_process or tools.call(\"bash\"",
    "typical search patterns are documented",
    "File location & reading discipline",
    "How to work",
    "issue multiple parallel tool calls",
    "Adapt your search approach",
    "Exploration pattern",
    "confirmed hits versus open questions",
    "use it directly without re-exploring",
    "do not broaden the scope",
  ]) {
    assert.ok(!prompt.includes(removed), removed);
  }
});

test("Explore prompt: 速度优先框架与并行批次指令（机制层 PARALLEL_SAFE_TOOLS 并发执行同批只读调用）", () => {
  const prompt = buildExploreSubagentPrompt();
  // 速度优先：fast agent 定位 + 聪明选择工具。
  assert.ok(prompt.includes("fast agent that returns output as quickly as possible"));
  assert.ok(prompt.includes("pick the tool that answers the question in the fewest steps"));
  // 并行批次：多个独立搜索/读取放同一批并发执行（直接压低轮次与预算消耗）。
  assert.ok(prompt.includes("parallel tool calls in one batch"));
  assert.ok(prompt.includes("execute concurrently"));
  // 节选读取：读区间而不是整文件（定位代码而非评审代码）。
  assert.ok(prompt.includes("reading excerpts rather than whole files"));
  assert.ok(prompt.includes("offset/limit"));
  assert.ok(prompt.includes("locate code and evidence"));
  // 显式只读禁令：枚举禁止操作而不是一句话带过。
  assert.ok(prompt.includes("strictly prohibited from creating, modifying, deleting, moving, or copying files"));
});

test("Explore exposes run_script in both modes without granting shell or writes", () => {
  const allowed = new Set(EXPLORE_SUBAGENT_ALLOWED_TOOLS);
  for (const mode of ["agent", "spec"] as const) {
    const tools = allEnhancedTools({ mode }).filter(t => allowed.has(t.function.name));
    const names = tools.map(t => t.function.name);
    assert.ok(names.includes("run_script"));
    assert.ok(names.includes("grep"));
    assert.ok(names.includes("glob"));
    assert.ok(names.includes("read_file"));
    for (const name of ["bash", "write_file", "apply_patch", "dispatch_agent", "ask_user", "type_check", "save_memory", "list_dir"]) {
      assert.ok(!names.includes(name), name);
    }
  }
});

test("Explore 白名单含 save_extract：exploreLoop 与 readOnly 装配下仍注册，与主循环同一套压缩语义", () => {
  assert.ok(EXPLORE_SUBAGENT_ALLOWED_TOOLS.includes("save_extract"));
  const allowed = new Set(EXPLORE_SUBAGENT_ALLOWED_TOOLS);
  for (const mode of ["agent", "spec"] as const) {
    const tools = allEnhancedTools({ mode, exploreLoop: true }).filter(t => allowed.has(t.function.name));
    const saveExtract = tools.find(t => t.function.name === "save_extract");
    assert.ok(saveExtract, mode);
    // 只读工具：登记摘录不触碰工作区，符合 Explore 的只读沙箱。
    assert.equal(saveExtract?.readOnly, true);
    assert.ok(READONLY_TOOLS.has("save_extract"));
    // 提交工具与 save_extract 同时在位（结构性收口不受影响）。
    assert.ok(tools.some(t => t.function.name === "submit_report"));
    assert.ok(tools.some(t => t.function.name === "read_file"));
  }
});

test("Explore 结构性收口：白名单含 submit_report，且仅 exploreLoop 门控下注册", () => {
  // 白名单含 submit_report（提交即结束循环的只读控制流工具）。
  assert.ok(EXPLORE_SUBAGENT_ALLOWED_TOOLS.includes("submit_report"));
  // 工具清单门控：exploreLoop 注册 submit_report；默认（主循环）
  // 不注册它——机制层防误用。
  const exploreNames = allEnhancedTools({ mode: "agent", exploreLoop: true }).map(t => t.function.name);
  assert.ok(exploreNames.includes("submit_report"));
  for (const mode of ["agent", "spec"] as const) {
    assert.ok(!allEnhancedTools({ mode }).map(t => t.function.name).includes("submit_report"));
  }
});

test("Explore prompt 不再要求 Final Report 标题（runner 统一包装）", () => {
  const prompt = buildExploreSubagentPrompt();
  assert.ok(!prompt.includes("## Final Report"));
  // 内容契约保留：证据引用 + 明确结论。
  assert.ok(prompt.includes("workspace-relative file paths and line numbers"));
  assert.ok(prompt.includes("clear conclusion"));
});

test("Explore prompt 报告契约：路径+行号引用，不再强制摘录格式", () => {
  const prompt = buildExploreSubagentPrompt();
  // 实质要求保留：路径+行号引用、明确结论。
  assert.ok(prompt.includes("workspace-relative file paths and line numbers"));
  assert.ok(prompt.includes("clear conclusion"));
  // 摘录可能过期：patch 前必须重新 read_file（实质提醒保留）。
  assert.ok(prompt.includes("Excerpts may go stale"));
  assert.ok(/read_file a file again before patching it/.test(prompt));
  // 报告面向父级代理：保留路径行号，复用唯一英文契约。
  assert.ok(prompt.includes("This report is for the parent agent, not the user"));
  assert.ok(prompt.includes("Format the reply as Markdown"));
  assert.ok(prompt.includes("Reports are for people to read"));
  assert.ok(prompt.includes("concise, plain language"));
  assert.ok(prompt.includes("Never claim that something passed unless it was verified"));
  assert.ok(!prompt.includes("Do not list changed files or symbols"));
  const reportTool = allEnhancedTools({ mode: "agent", exploreLoop: true })
    .find(t => t.function.name === "submit_report");
  assert.ok(reportTool?.function.description.includes("Reports are for people to read"));
  assert.ok(reportTool?.function.description.includes("Format the reply as Markdown"));
  assert.ok(reportTool?.function.description.includes("Never claim that something passed unless it was verified"));
  // 已删：path:Lx-Ly 强制形式、≤3 行 verbatim 摘录、1500 字符预算等格式骨架。
  assert.ok(!prompt.includes("path:Lx-Ly"));
  assert.ok(!prompt.includes("verbatim excerpt of up to 3 source lines"));
  assert.ok(!/1500 characters/.test(prompt));
  // 旧策略（不复述读过的内容）已反转。
  assert.ok(!prompt.includes("Include code snippets only when the exact text is load-bearing"));
  assert.ok(!prompt.includes("do not recap code you merely read"));
});

test("Explore prompt 把 submit_report 声明为唯一成功出口", () => {
  const prompt = buildExploreSubagentPrompt();
  assert.ok(prompt.includes("submit_report"));
  assert.ok(/only successful exit/i.test(prompt));
  // 找不到的点显式写入报告后照常提交，而不是继续搜索。
  assert.ok(/submit anyway rather than searching further/.test(prompt));
});

test("Explore prompt 范围纪律：命名锚点之外即越界（子代理侧的范围限制）", () => {
  const prompt = buildExploreSubagentPrompt();
  for (const text of [
    "Start at the narrowest named anchor",
    "Stay inside the task's named scope",
    "out of scope unless the question cannot be answered without it",
    "Search hits outside the named scope are noise",
    "Do not enumerate directories or run untargeted repository-wide searches",
    "exact, narrow glob/grep pattern",
    "search one explicitly relevant directory only",
    "Default to one or two confirming reads",
    "state the gap in the report and call submit_report rather than continuing to search",
    "Do not enumerate directories or run untargeted repository-wide searches",
    "node_modules, dist, build output, .git",
  ]) {
    assert.ok(prompt.includes(text), text);
  }
});

test("Explore prompt 任务 intake：收到上游 brief 先细化，锚点修正回写报告", () => {
  const prompt = buildExploreSubagentPrompt();
  for (const text of [
    "Task intake (mandatory — refine the upstream brief before acting)",
    "restate the delegated question in one sentence",
    "Split the question into the core",
    "Verify the brief's named anchors",
    "relocate it and report the correction explicitly",
    "Decide your first targeted action before acting",
  ]) {
    assert.ok(prompt.includes(text), text);
  }
  // 报告契约要求锚点修正显式可见，父级据此修正计划。
  assert.ok(/a silent correction is wasted work/.test(prompt));
});

test("Explore prompt 已确认锚点小节：有锚点渲染独立段，空锚点整节省略", () => {
  const withAnchors = buildExploreSubagentPrompt({}, undefined, [
    "packages/core/src/harness/loop.ts:369-371 (dispatchSubagent)",
    "packages/core/src/harness/tools/fs-shared.ts",
  ]);
  assert.ok(withAnchors.includes("=== 任务分解阶段已确认锚点 ==="));
  assert.ok(withAnchors.includes("不要重新定位或重复探索"));
  assert.ok(withAnchors.includes("- packages/core/src/harness/loop.ts:369-371 (dispatchSubagent)"));
  assert.ok(withAnchors.includes("- packages/core/src/harness/tools/fs-shared.ts"));
  // 既有纪律措辞不受影响。
  assert.ok(withAnchors.includes("Search breadth: focused"));
  assert.ok(withAnchors.includes("One principle: read less"));
  for (const empty of [undefined, [], ["", "   "]]) {
    const prompt = buildExploreSubagentPrompt({}, undefined, empty);
    assert.ok(!prompt.includes("任务分解阶段已确认锚点"));
  }
});
