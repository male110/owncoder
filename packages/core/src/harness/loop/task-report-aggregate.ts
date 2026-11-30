/**
 * 多任务最终报告聚合。
 *
 * worklist 有多个任务报告时，收尾不再只取最后一个任务的报告，而是追加
 * 一次无工具、关闭思考的 LLM 调用：输入仅为用户本轮原始输入
 * （ctx.opts.userMessage）+ 各任务终态报告按执行顺序的拼接，不带任何
 * 历史消息（ctx.messages / ctx.history / upstreamRelays 均不展开）。
 * 失败/中止/空结果降级回最后一个任务的报告，绝不抛错中断收尾。
 */
import { chatCompletionStream, writeEventLog } from "@owncoder/llm";
import type { TaskReport } from "./task-reports.ts";
import type { ReActLoopContext } from "./react-loop-context.ts";
import { FINAL_REPORT_CONTRACT_EN } from "./report-contract.ts";

const AGGREGATE_SYSTEM_PROMPT = `You are the final-report writer for a coding agent that just finished a multi-task worklist in one turn.

Input: the user's original request for this turn, plus the terminal report of every finished task, in execution order.
Write ONE final report for the user covering the whole worklist: what was done, which files changed, verification results, and any failed or unfinished items with their reasons.

Rules:
- Base the report only on the supplied task reports; never invent paths, symbols, results, or claims of success.
- Merge overlapping content across tasks; do not repeat each task report verbatim.
- Tasks marked failed or carrying a verification warning must stay visible as such; never present them as fully completed.
- No preamble, no explanations of your process.
${FINAL_REPORT_CONTRACT_EN}`;

/** 报告小节标题：任务编号 + 终态/失败类别/验证警告标注。 */
function reportHeading(report: TaskReport): string {
  const marks = [`status: ${report.status}`];
  if (report.failureKind) marks.push(`failure: ${report.failureKind}`);
  if (report.verificationWarning) marks.push(`verification warning: ${report.verificationWarning}`);
  return `## Task ${report.taskId} (${marks.join(", ")})`;
}

/**
 * 聚合各任务报告为最终正文。任何失败（超时、中止、空文本、输出被截断）
 * 都降级为最后一个任务的报告——调用方处于终态路径，不能因聚合失败丢结果。
 */
export async function aggregateTaskReports(ctx: ReActLoopContext): Promise<string> {
  const reports = ctx.taskReports;
  const fallback = reports.at(-1)?.report ?? "";
  const signal = ctx.opts.signal ?? ctx.toolCtx?.signal;
  if (signal?.aborted) return fallback;

  const userContent = [
    `# User request (this turn)`,
    ctx.opts.userMessage,
    "",
    `# Task reports (${reports.length}, in execution order)`,
    ...reports.map(
      (report) => `${reportHeading(report)}\n${report.report}`,
    ),
  ].join("\n\n");

  // 仅固定指令 + 用户原始输入 + 任务报告拼接，绝不携带历史消息。
  const messages = [
    { role: "system" as const, content: AGGREGATE_SYSTEM_PROMPT },
    { role: "user" as const, content: userContent },
  ];

  try {
    const result = await chatCompletionStream(ctx.model, messages, {
      // 无工具、关闭思考：模型只能基于报告拼接输出最终正文。
      tools: [],
      signal,
      apiKey: ctx.opts.llmApiKey,
      purpose: "task_report_aggregate",
      taskId: ctx.opts.sessionId,
      thinking: { effort: "none" },
      timeout: 120_000,
      onDelta: (text: string) => ctx.opts.onEvent?.({ type: "assistant_delta", text }),
    });
    if (signal?.aborted) return fallback;
    const choice = result.choices[0];
    const text = choice?.message?.content?.trim() ?? "";
    if (!text || choice?.finish_reason === "length") return fallback;
    // 聚合文本取代最后一个任务的报告成为本轮最终正文：同步 history 末条
    // assistant，保证落盘/召回看到的与最终报告一致（各任务原文仍在 taskReports）。
    const last = ctx.history[ctx.history.length - 1];
    if (last?.role === "assistant") {
      last.content = text;
    } else {
      ctx.history.push({ role: "assistant", content: text });
    }
    writeEventLog({
      category: "react_loop",
      message: `task reports aggregated into final report (llm, ${text.length} chars)`,
      details: {
        stageId: ctx.stageId,
        taskIds: reports.map((report) => report.taskId),
        chars: text.length,
      },
    });
    return text;
  } catch (error) {
    if (signal?.aborted) return fallback;
    writeEventLog({
      category: "react_loop",
      message: `task report aggregate fell back to last task report: ${(error as Error).message}`,
      details: {
        stageId: ctx.stageId,
        taskIds: reports.map((report) => report.taskId),
      },
    });
    return fallback;
  }
}
