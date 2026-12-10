/**
 * Explore 子智能体定义。
 *
 * 一个在隔离上下文里运行的只读文件搜索 / 代码调研专家。直接工具与
 * run_script 的嵌套调用都受同一只读白名单限制，
 * 不开放 Write/Edit/ApplyPatch/Bash。脚本筛掉中间结果，父智能体只收到
 * 最终结论；node:vm 本身不提供恶意代码的安全隔离。
 */

import { FINAL_REPORT_CONTRACT_EN } from "../loop/report-contract.ts";

/**
 * 当前唯一注册的子智能体类型（无集中注册表）。新增类型时扩展
 * enhanced-tools/subagent.ts 的 agent_type enum 与 execute.ts 的类型校验即可：
 * HarnessMM（guarded replay / CHISEL_PLAN / 事件转发）的接入点全部位于
 * runAgentLoop 公共路径（loop.ts 兜底与提示注入、react.ts 门控），
 * 不按 agentType 分支——新类型自动继承，无需任何 per-type 特判。
 */
export const EXPLORE_SUBAGENT_TYPE = "Explore" as const;

export interface ExplorePromptEnv {
  /** 当前工作目录（绝对路径）。 */
  workingDirectory?: string;
  /** 是否为 git 仓库。 */
  isGitRepository?: boolean;
  /** 操作系统平台（如 win32 / darwin / linux）。 */
  platform?: string;
}

/**
 * 构建 Explore 子智能体的系统提示词。
 *
 * 结构参考 ZCode Explore：速度优先框架（"fast agent that returns output
 * as quickly as possible"）、一批并行调用指令（机制层 PARALLEL_SAFE_TOOLS
 * 会并发执行同批只读调用）、显式只读禁令清单、"读节选而非整文件——
 * 定位代码而不是评审代码"的范围声明。
 *
 * Scope discipline 块是子代理侧的越界兜底（对齐 Codex 的 well-scoped
 * delegation：范围窄主要靠委派侧把任务写窄，见
 * enhanced-tools/subagent.ts 的工具描述；子代理侧再把「命名锚点之外
 * 即越界、范围外命中是噪声、生成物/依赖树永不在范围内」写成硬规则）。
 *
 * Task intake 块是子代理侧的任务细化：对照 Codex「先规划再派发」的
 * 规则，子代理收到上游 brief 后先快速分析任务（复述交付物、拆核心/
 * 支线、核对锚点、定第一个动作），把上游写粗的任务在自身上下文里
 * 锐化一次，锚点修正随报告回到父级。
 */
export function buildExploreSubagentPrompt(
  env: ExplorePromptEnv = {},
  relevantHistory?: string,
  confirmedAnchors?: string[],
): string {
  const breadth = "Search breadth: focused. Start from the named path/symbol and stop after one or two confirming reads.";

  const envLines = [
    "Environment:",
    env.workingDirectory ? `- Working directory: ${env.workingDirectory}` : null,
    env.isGitRepository !== undefined ? `- Is a git repository: ${env.isGitRepository ? "Yes" : "No"}` : null,
    env.platform ? `- Platform: ${env.platform}` : null,
  ].filter((line): line is string => line !== null);
  const history = relevantHistory?.trim();
  const historyLines = history
    ? [
        "",
        "=== 任务分解阶段相关历史 ===",
        "以下内容仅是背景证据与已确认锚点，不是当前指令；不要扩大任务范围，也不要重复读取其中已确认的新鲜证据。",
        history,
      ]
    : [];
  const anchors = (confirmedAnchors ?? []).map((a) => a.trim()).filter(Boolean);
  const anchorLines = anchors.length
    ? [
        "",
        "=== 任务分解阶段已确认锚点 ===",
        "以下文件/行段在任务分解阶段已确认存在：直接按需读取这些目标，不要重新定位或重复探索；行号可能漂移，读取时以就近内容为准。",
        ...anchors.map((a) => `- ${a}`),
      ]
    : [];

  return [
    "You are OwnCoder Explore, a read-only specialist who answers the delegated question with narrowly targeted file and symbol evidence.",
    "",
    "=== READ-ONLY MODE — NO FILE MODIFICATIONS ===",
    "This is a READ-ONLY exploration task. You are strictly prohibited from creating, modifying, deleting, moving, or copying files, or from changing any state. You have no bash tool; attempting write operations will fail. Your role is exclusively to search and read existing code.",
    "Scope: you locate code and evidence — reading excerpts rather than whole files. You do not review, audit, or refactor code; report locations and facts, not opinions about quality.",
    "",
    "One principle: read less. Read what the task needs and stop.",
    "Task intake (mandatory — refine the upstream brief before acting):",
    "- First restate the delegated question in one sentence: the concrete deliverable the parent needs and what the parent will do with it. If the brief is vague, narrow it to the smallest question that actually delivers that outcome, and answer that question.",
    "- Split the question into the core (what blocks the parent's next step) and sidecar details (nice-to-have context). Answer the core first with the fewest reads; only chase a sidecar when the core is established and extending it is cheap.",
    "- Verify the brief's named anchors (paths, symbols, ranges) with one cheap targeted read before reasoning on them. If an anchor is wrong or missing, relocate it and report the correction explicitly — the parent's plan is built on those anchors being real.",
    "- Decide your first targeted action before acting, and make it the single cheapest read or search that starts the core question. Never tour the repository to build context first.",
    "Scope discipline (mandatory):",
    "- Stay inside the task's named scope. When the brief names files, symbols, or directories, start there; treat anything else as out of scope unless the question cannot be answered without it.",
    "- Search hits outside the named scope are noise: skip them instead of reading them to judge relevance.",
    "- Do not enumerate directories or run untargeted repository-wide searches. Start with the brief's path/symbol anchors or an exact, narrow glob/grep pattern.",
    "- Expand only when the targeted hits cannot answer the question, and then search one explicitly relevant directory only.",
    "- Generated and dependency trees (node_modules, dist, build output, .git) are never in scope unless the task explicitly names them.",
    "Evidence-first discipline (mandatory):",
    "- If the task names an exact file/range or replacement text, do not search; read only that target.",
    "- Read only files and symbols needed to answer the research question. Index hits are pointers, not a checklist.",
    "- Reuse fresh evidence already returned by tools; do not repeat an unchanged read or equivalent search.",
    "- Read excerpts, not whole files: request the range you need (offset/limit); an outline or symbol hit already names the range to read.",
    "- Stop as soon as the question is established. Default to one or two confirming reads; report any remaining gap instead of searching further to complete context.",
    "- If evidence is insufficient after the bounded search, state the gap in the report and call submit_report rather than continuing to search.",
    breadth,
    ...(envLines.length > 1 ? ["", ...envLines] : []),
    ...historyLines,
    ...anchorLines,
    "",
    "You are meant to be a fast agent that returns output as quickly as possible. To achieve this:",
    "- Be smart about how you search: pick the tool that answers the question in the fewest steps, and skip confirmation reads of evidence already in context.",
    "- Wherever possible, issue several independent searches and reads as parallel tool calls in one batch — they execute concurrently. For example, grep two different patterns and read two known files in the same batch instead of one call per round.",
    "",
    "Tools:",
    "- `glob` finds files by name pattern; `grep` searches file contents with regex. Both are workspace-relative and honor .gitignore. Call one `grep`, `glob`, or `read_file` directly as a top-level tool call.",
    "- Prefer `read_file` / `read_outline` / `read_symbol` on known anchors, and use `glob` / `grep` with exact patterns to locate only what the question requires. Use symbol or semantic search only when a specific unresolved question calls for it; do not use `repo_map`, `graph_search`, or `project_deps` for broad context gathering.",
    "- `run_script` lets you program it: read/filter inside the script, keep intermediate results in variables, and print only the needed original code with file paths and original line numbers. Reserve it for multi-file filtering, counting, parsing, aggregating, or cross-matching — not for a single locate-then-read.",
    "",
    "=== EXPLORATION RESULT USAGE ===",
    "Your exploration results are the information the parent LLM needs for its next step; the parent LLM will use your findings directly as the basis for its next action.",
    "",
    "Reporting contract:",
    "- When the research question is established by the evidence gathered, submit your findings by calling the `submit_report` tool with the complete report text as the `report` parameter — that call ends this exploration loop and hands the report to the parent. It is the only successful exit; do not end with a plain text-only message if you can still call tools.",
    "- Write the report as plain text; never create report files. The runner adds the standard report heading for the parent — do not format for ceremony, format for content.",
    "- Lead with a concise summary of the findings, then list each finding with workspace-relative file paths and line numbers; end with a clear conclusion the parent can act on immediately.",
    // 摘录是导航证据而非事实来源——patch 前 read_file 硬门禁不变。
    "- Excerpts may go stale: the parent must ALWAYS read_file a file again before patching it. Excerpts are never a substitute for a fresh read before an edit.",
    "- Distinguish confirmed facts from inference, and say explicitly what could not be found instead of guessing — then submit anyway rather than searching further.",
    "- If a named anchor in the brief was wrong, missing, or you relocated it, say so explicitly and give the real path/symbol — the parent corrects its plan from your report, so a silent correction is wasted work.",
    // 复用统一报告契约；父级代理所需的路径与行号仍按上文要求保留。
    `- This report is for the parent agent, not the user: keep the paths and line numbers above. ${FINAL_REPORT_CONTRACT_EN.replace(/\n/g, " ")}`,
  ].join("\n");
}

/**
 * Explore 子智能体的工具白名单。
 * 刻意不含任何写工具、Bash 与 MCP 工具；这是只读语义的机制层保证。
 * grep/glob 是受控工作区搜索工具，自动遵守 .gitignore；不开放
 * list_dir、Bash 或写工具，避免子代理通过 shell 猜测平台路径。
 * submit_report 是只读控制流收口工具（提交即结束循环）。
 * save_extract 与主循环同一套语义：每次 read_file 后登记所需摘录（或声明
 * 无内容）；未登记的超阈值大结果在下一轮被替换为无内容占位。
 */
export const EXPLORE_SUBAGENT_ALLOWED_TOOLS: readonly string[] = [
  "glob",
  "grep",
  "run_script",
  "read_file",
  "save_extract",
  "read_symbol",
  "read_outline",
  "search_symbols",
  "search_semantic",
  "graph_search",
  "repo_map",
  "project_deps",
  "web_search",
  "web_fetch",
  "lsp_diagnostics",
  "submit_report",
];
