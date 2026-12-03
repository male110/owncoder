/**
 * 子智能体调度。
 *
 * 父智能体通过 dispatch_agent 工具把一个只读调研任务派发给 Explore 子
 * 智能体。子智能体在独立的 runAgentLoop 里运行：独立的 system prompt、
 * 空历史、白名单沙箱（仅只读工具）。它在探索中产生的 grep 命中和整
 * 文件内容只存在于它自己的上下文，父智能体只收到最终结论文本——从
 * 架构上消除探索噪声对主上下文的污染。
 *
 * 子循环与父循环共享 workspace、索引、codemap 和中止信号；不共享
 * history、memory、checkpoint 和 MCP，保证子调研无副作用。
 */
import type { IndexClient } from "@owncoder/index";
import type { SystemWorkflowConfig } from "@owncoder/settings";
import type { AgentMode } from "@owncoder/shared";
import type { ToolContext } from "../execute.ts";
import type { SubagentProvenance, TurnEventInput } from "../loop/types.ts";
import { isGitRepo } from "../../git.ts";
import {
  buildExploreSubagentPrompt,
  type ExplorePromptEnv,
  EXPLORE_SUBAGENT_ALLOWED_TOOLS,
  EXPLORE_SUBAGENT_TYPE,
} from "./explore-subagent.ts";
import {
  type NavigationFileHit,
  queryIndexNavigation,
  renderNavigationBlock,
} from "../index-navigation.ts";
import { isRedactionEnabled, redactPromptSecrets } from "../redact.ts";

export interface DispatchSubagentRequest {
  /**
   * 支持 "Explore"（通用只读调研）；其他值由调用方提前拒绝。
   * HarnessMM 不按此字段分支：任何类型（含未来新增）经 runAgentLoop
   * 即自动继承 guarded replay / CHISEL_PLAN（loop.ts 公共兜底）。
   */
  agentType: string;
  /** 派给子智能体的具体调研问题，原样作为它的 user 消息。 */
  task: string;
  /** 任务分解阶段提取的背景证据；仅注入提示词，不作为子代理指令。 */
  relevantHistory?: string;
  /**
   * 任务分解阶段已确认的文件/行段锚点（由 loop.ts 从当前任务
   * executionGuidance 自动提取）；渲染为提示词独立小节，空时省略。
   */
  confirmedAnchors?: string[];
  /**
   * 续接：由父循环（loop.ts 的 dispatchSubagent 闭包）解析 continueAgentId 后
   * 注入的既有子代理消息转录。携带时跳过系统提示/导航块构建与历史注入，
   * userMessage 作为新 user 消息追加到转录末尾——子代理读过的内容全部保留。
   */
  initialMessages?: import("@owncoder/llm").ChatMessage[];
  /** 父循环解析的续接 id；runExploreSubagent 自身不解析，仅原样透传给 loop。 */
  continueAgentId?: string;
}

/** 子代理一次运行的完整产出：报告文本 + 可注册为续接线程的消息转录。 */
export interface SubagentRunResult {
  report: string;
  /** 本轮结束时的 LLM 消息转录；无 agentMessages 的旧调用方为 undefined。 */
  transcript?: import("@owncoder/llm").ChatMessage[];
}

/** 续接解析结果：拒绝（带原因串）/ 续接（带种子转录）/ 全新派发。 */
export type ContinuationResolution =
  | { kind: "refused"; message: string }
  | { kind: "continue"; initialMessages: import("@owncoder/llm").ChatMessage[] }
  | { kind: "fresh" };

/**
 * 解析 dispatch_agent 的 continueAgentId：仅 Explore 可续接；
 * 未知 id 拒绝而不是静默新起——父智能体必须明确看到续接失败。
 * 纯函数，由 loop.ts 的 dispatcher 传入当前轮次线程表调用。
 */
export function resolveContinuation(
  request: { continueAgentId?: string; agentType: string },
  threads: Map<string, import("@owncoder/llm").ChatMessage[]>,
): ContinuationResolution {
  if (!request.continueAgentId) return { kind: "fresh" };
  if (request.agentType !== EXPLORE_SUBAGENT_TYPE) {
    return {
      kind: "refused",
      message: `[Explore continuation refused: continueAgentId is only supported for "Explore", not "${request.agentType}"; dispatch a fresh agent without it.]`,
    };
  }
  const thread = threads.get(request.continueAgentId);
  if (!thread) {
    return {
      kind: "refused",
      message: `[Explore continuation refused: unknown continueAgentId "${request.continueAgentId}" (threads live for one parent turn); dispatch a fresh agent without it.]`,
    };
  }
  return { kind: "continue", initialMessages: thread };
}

export interface DispatchSubagentDeps {
  workspaceRoot: string;
  sessionId: string;
  workflow: SystemWorkflowConfig;
  mode: AgentMode;
  index: IndexClient;
  codemap?: ToolContext["codemap"];
  llmApiKey?: string | null;
  signal?: AbortSignal;
  renderPage?: ToolContext["renderPage"];
  /** 危险 bash 命令确认回调；缺失时子循环内危险命令会被硬拦截且无法弹窗确认。 */
  confirmDangerousBash?: (command: string) => Promise<boolean>;
  /** Auto-approve dangerous bash commands (settings modes.agent.autoApproveBash). */
  autoApproveDangerousBash?: boolean;
  onEvent?: (ev: TurnEventInput) => void;
  /** Parent request ledger shared by this isolated child loop. */
  budget?: import("../budget-ledger.ts").BudgetLedger;
  /** 父循环的共享读取缓存；子代理的 read_file 写入其中（origin="subagent"）。缺省时子循环自建私有实例。 */
  evidenceStore?: import("../evidence-store.ts").EvidenceStore;
}

/**
 * 迭代预算按子智能体角色分级。预算只统计模型往返：纯工具调用轮同样计数，
 * 因此这里要为"最后写报告"留出余量。
 */
const EXPLORE_MAX_ITERATIONS = 40;

/** 转发给父回合的事件：工具执行流（用于状态展示）、warning/error 与回放决策。 */
const FORWARDED_EVENT_TYPES = new Set(["tool_start", "tool_end", "warning", "error", "guarded_replay"]);
/** 镜像工具事件 id 前缀，避免与父循环自己的工具调用 id 冲突。 */
const SUBAGENT_TOOL_ID_PREFIX = "subagent-tool";
/**
 * stageId 单调序号：dispatch_agent 是并行安全工具，一批可并发多个子循环；
 * 只用 Date.now() 时同一毫秒并发派发会生成相同 stageId，导致
 * stage_start/stage_done 配对错乱与转发工具事件 id 冲突。
 */
let subagentStageSeq = 0;

/** brief 中已点名的 workspace 相对文件锚点（含可选 :line / #Lx-Ly 后缀）。 */
const TASK_FILE_ANCHOR_RE =
  /(?:^|[\s`"'(\[])((?:[\w.-]+[/\\])+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,9})(?=[:#L\d\s`"')\].,;，。；]|$)/g;

/**
 * brief 是否已点名具体文件锚点：已点名时子代理应直达具名文件，
 * 冷启动索引导航块只会引入无关起点，整体跳过。
 */
export function taskNamesFileAnchors(task: string): boolean {
  TASK_FILE_ANCHOR_RE.lastIndex = 0;
  return TASK_FILE_ANCHOR_RE.test(task);
}

/** 自动转发锚点上限：过多锚点会稀释 brief 的核心问题。 */
const MAX_CONFIRMED_ANCHORS = 12;

/**
 * 从任务分解的 executionGuidance/title 提取已确认锚点：workspace 相对
 * 文件路径（含 :line / :x-y / #Lx-Ly 后缀），并携带紧随其后的符号名。
 * 与 brief 中已出现的锚点去重；去重、限量（≤ MAX_CONFIRMED_ANCHORS）。
 */
export function extractConfirmedAnchors(text: string, brief = ""): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re =
    /(?:^|[\s`"'(\[])((?:[\w.-]+[/\\])+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)?)(?=$|[\s`"')\].,;:，。；])/g;
  for (const m of text.matchAll(re)) {
    const anchor = m[1]!.replace(/\\/g, "/");
    const path = anchor.split(/[:#]/)[0]!;
    if (seen.has(path) || brief.includes(anchor) || brief.includes(path)) continue;
    seen.add(path);
    const rest = text.slice((m.index ?? 0) + m[0]!.length);
    const symbol = rest.match(/^[\s`]*(?:的\s*)?([A-Za-z_$][A-Za-z0-9_$]{2,})\b/)?.[1];
    out.push(symbol ? `${anchor} (${symbol})` : anchor);
    if (out.length >= MAX_CONFIRMED_ANCHORS) break;
  }
  return out;
}

/** 冷启动导航块最多保留的文件数（top 3，避免无关命中淹没 brief）。 */
const NAV_MAX_FILES = 3;

/** 路径/符号 → 小写词元集合（按分隔符与驼峰切分），用于与 task 文本做重叠过滤。 */
function navTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const part of text.split(/[^A-Za-z0-9]+/)) {
    if (!part) continue;
    for (const piece of part.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(" ")) {
      const token = piece.toLowerCase();
      if (token.length >= 3 && !/^\d+$/.test(token)) out.add(token);
    }
  }
  return out;
}

/**
 * 冷启动导航命中的相关性过滤：命中路径或符号词元与 task 文本至少
 * 重叠一个词元才保留，最多 NAV_MAX_FILES 个文件；全部无关时返回空
 * 数组（调用方跳过注入，不输出空标题）。
 */
export function filterNavigationHitsForTask(
  task: string,
  hits: NavigationFileHit[] | undefined,
): NavigationFileHit[] {
  if (!hits?.length) return [];
  const taskTokens = navTokens(task);
  if (taskTokens.size === 0) return [];
  const relevant = hits.filter((hit) => {
    const candidates = [hit.path, ...hit.symbols.map((s) => s.name)];
    return candidates.some((text) => [...navTokens(text)].some((t) => taskTokens.has(t)));
  });
  return relevant.slice(0, NAV_MAX_FILES);
}

/**
 * 运行一个 Explore 子智能体并返回它的最终结论文本与消息转录。
 * 通过依赖注入 runAgentLoop，避免 subagent → loop 的静态导入环。
 */
export async function runExploreSubagent(
  request: DispatchSubagentRequest,
  deps: DispatchSubagentDeps,
): Promise<SubagentRunResult> {
  const { runAgentLoop } = await import("../loop.ts");
  if (deps.budget) {
    const reservation = deps.budget.charge("subagents");
    if (!reservation.ok) {
      const reason = reservation.reason ?? "subagent budget exhausted";
      return { report: `## Final Report\n\nExplore suppressed: ${reason}.` };
    }
  }
  const maxIterations = EXPLORE_MAX_ITERATIONS;

  // start/done 共用同一个 id，保证阶段条能正确配对收口。
  // 追加单调序号：并行派发（同一批多个 dispatch_agent）即使落在同一毫秒
  // 也不会生成相同 id。
  const stageId = `subagent-explore-${Date.now()}-${++subagentStageSeq}`;

  const env: ExplorePromptEnv = {
    workingDirectory: deps.workspaceRoot,
    isGitRepository: await isGitRepo(deps.workspaceRoot).catch(() => undefined),
    platform: process.platform,
  };

  // 续接（initialMessages）：跳过系统提示与导航块构建——转录头部已含系统提示，
  // 续接的追问不重复冷启动检索；userMessage 由 loop 追加到转录末尾。
  const isContinuation = Boolean(request.initialMessages);
  // 冷启动导航块两道闸门：brief 已点名文件锚点 → 跳过索引查询；
  // 否则对命中做 task 词元重叠过滤（top 3），全部无关时不注入。
  const navHits = isContinuation || taskNamesFileAnchors(request.task)
    ? []
    : filterNavigationHitsForTask(request.task, await queryIndexNavigation(deps.index, request.task));
  const navBlock = navHits.length
    ? "\n\n" + renderNavigationBlock(
        "Starting points from the index — go straight to the named file and range",
        navHits,
      )
    : "";

  const userMessage = request.task;
  const basePrompt = buildExploreSubagentPrompt(env, request.relevantHistory, request.confirmedAnchors);
  const systemPromptOverride = isContinuation ? undefined : basePrompt + navBlock;
  const redact = (text: string) => isRedactionEnabled(deps.workflow)
    ? redactPromptSecrets(text, deps.workflow.secrets?.patterns)
    : text;
  deps.onEvent?.({
    type: "stage_start",
    id: stageId,
    nodeType: "subagent",
    label: `Explore: ${redact(userMessage).slice(0, 60)}`,
  });

  let ok = false;
  let finalReport: string | undefined;
  let failureReason: string | undefined;
  let diagnosticForwarded = false;
  try {
    const result = await runAgentLoop({
      mode: deps.mode === "spec" ? "spec" : "agent",
      workspaceRoot: deps.workspaceRoot,
      sessionId: deps.sessionId,
      workflow: deps.workflow,
      index: deps.index,
      codemap: deps.codemap,
      // 隔离的关键：空历史 + 不注入父级计划/任务/记忆。
      history: [],
      userMessage,
      signal: deps.signal,
      llmApiKey: deps.llmApiKey ?? null,
      renderPage: deps.renderPage,
      confirmDangerousBash: deps.confirmDangerousBash,
      autoApproveDangerousBash: deps.autoApproveDangerousBash,
      maxIterations,
      // 机制层只读沙箱：白名单之外的工具全部不可用。
      allowedTools: [...EXPLORE_SUBAGENT_ALLOWED_TOOLS],
      readOnly: true,
      systemPromptOverride,
      // 续接种子：预置转录替代从零构建消息；userMessage 追加到转录末尾，
      // scheduler 的历史注入由 userMessageInjected 初值置位跳过。
      ...(request.initialMessages ? { initialMessages: request.initialMessages } : {}),
      // 预算耗尽时追加一次无工具强制总结，保证父智能体拿到已收集的发现。
      forcedFinalReportOnLimit: true,
      budget: deps.budget,
      ...(deps.evidenceStore ? { evidenceStore: deps.evidenceStore } : {}),
      // 子代理结构性收口：注册 submit_report 提交工具、子代理版预算提示、
      // 报告契约的强制总结。主循环不设置，永远看不到提交工具。
      exploreLoop: true,
      // 跳过 context_gather / task_decompose / verify / present_changes，
      // 只跑工具循环并产出纯文本报告。
      leanPipeline: true,
      // 转发工具执行流、warning/error 与 guarded_replay 决策事件（进入主
      // 会话 conversation-stats）；工具事件打上子智能体来源、改写 id 避免
      // 与父循环冲突，guarded_replay 无 id 需改写直接透传，其余事件
      // （delta/气泡）不污染主 UI。
      onEvent: (ev: TurnEventInput) => {
        if (!FORWARDED_EVENT_TYPES.has(ev.type)) return;
        if (ev.type === "warning" || ev.type === "error") diagnosticForwarded = true;
        if (ev.type === "tool_start" || ev.type === "tool_end") {
          const provenance: SubagentProvenance = {
            agentType: EXPLORE_SUBAGENT_TYPE,
            id: stageId,
            task: redact(userMessage).slice(0, 80),
          };
          ev = {
            ...ev,
            id: `${SUBAGENT_TOOL_ID_PREFIX}-${stageId}-${ev.id}`,
            subagent: provenance,
          };
        }
        deps.onEvent?.(ev);
      },
    });

    const report = result.assistantText?.trim() ?? "";
    const heading = /^## Final Report[^\S\r\n]*(?:\r?\n|$)/i;
    const body = report.replace(heading, "").trim();
    const partial = /^\[Explore partial result\b/i.test(body);
    const aborted = result.aborted === true || deps.signal?.aborted === true;
    const blockedReason = result.blockedReason?.trim() || undefined;
    if (!body) {
      const reason = blockedReason ?? (aborted ? "loop terminated early" : undefined);
      failureReason = reason ?? "subagent finished without producing a report";
      finalReport = `## Final Report\n\nExplore subagent finished without producing a report${reason ? ` (${reason})` : ""}.`;
      return { report: finalReport };
    }
    const wrappedReport = heading.test(report) ? report : `## Final Report\n\n${report}`;
    ok = !result.blocked && !aborted && !partial;
    if (partial) {
      // 即使子循环在外层加了报告标题，也要让 partial 标记留在首位。
      finalReport = body;
      failureReason = blockedReason ?? (aborted ? "loop terminated early" : "subagent produced only a partial report");
    } else if (!ok) {
      failureReason = blockedReason ?? (aborted ? "loop terminated early" : "reached the iteration limit");
      finalReport = `[Explore partial result: ${failureReason}; findings below may be incomplete]\n\n${wrappedReport}`;
    } else {
      finalReport = wrappedReport;
    }
    return { report: finalReport, transcript: result.agentMessages };
  } catch (error) {
    failureReason = error instanceof Error ? error.message || "subagent failed" : String(error);
    throw error;
  } finally {
    deps.onEvent?.({
      type: "stage_done",
      id: stageId,
      nodeType: "subagent",
      label: "Explore finished",
      ok,
      ...(finalReport !== undefined ? { report: redact(finalReport) } : {}),
    });
    if (!ok && !diagnosticForwarded && failureReason) {
      deps.onEvent?.({ type: "warning", message: `Explore 未完成：${redact(failureReason)}` });
    }
  }
}

export { EXPLORE_SUBAGENT_TYPE };
