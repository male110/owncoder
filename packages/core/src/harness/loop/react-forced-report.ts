/**
 * 预算耗尽时的强制最终报告轮。
 *
 * 当 ReAct 循环把迭代预算全部花在工具调用上、始终没有输出结论文本时，
 * 普通的终态只能拿到空内容，父智能体会收到一句无信息量的占位语，之前
 * 所有搜索证据被静默丢弃。这里在循环耗尽后追加一次**无工具**模型调用：
 * 强制模型基于随请求提供的用户输入、任务报告与已有助手文本写出报告
 * （含已确认事实与未确认缺口）。该调用是**独立请求**：不带对话历史，
 * 也不带任何工具调用结果。
 * 该调用失败或仍无文本时，回退为拼接历史中已有的 assistant 文本。
 */
import { chatCompletionStream, type ChatMessage } from "@owncoder/llm";
import type { ReActLoopContext } from "./react-loop-context.ts";

// 报告风格整体采用 Codex 最终消息规则：只给软性风格指引，篇幅随结果规模自适应，而非固定模板。
const FORCED_REPORT_SYSTEM = [
  "You are writing the final report for a search task whose budget is exhausted.",
  "You receive the user request, the reports of any sub-tasks, and the assistant notes gathered so far.",
  "Do not call any tools. Do not create files.",
  "FINAL MESSAGE STYLE: Write it like an update from a concise teammate — lead with the outcome, then only the context needed to understand it. Add structure only when it improves scanability; headers are optional, short, in **Title Case**; bullets start with '- ', one line each, 4–6 per list, never nested. Wrap commands, paths and identifiers in backticks and reference files with a start line, e.g. path/to/file.ts:42. Keep the tone concise, factual, present tense and self-contained (no 'above' or 'below').",
  "ADAPT VERBOSITY TO THE RESULT: tiny result → 2–5 sentences or at most 3 bullets, no headers; medium → at most 6 bullets; large or multi-part → 1–2 bullets per area. Never include before/after pairs or large code blocks.",
  "For substantial work still say what was found or changed and why; if something could not be verified or completed, state that explicitly as a remaining gap rather than hiding it. If a natural next step exists, suggest it concisely as a numbered list of options.",
].join(" ");

/** 拼装独立请求的素材：用户输入、各子任务报告、已有助手文本。 */
function buildForcedReportUserContent(ctx: ReActLoopContext, instruction: string, notes: string): string {
  const parts: string[] = [];
  parts.push(`## User request\n\n${ctx.opts.userMessage}`);
  const reports = ctx.taskReports.filter((report) => report.report.trim());
  if (reports.length > 0) {
    const sections = reports.map(
      (report, index) =>
        `### Sub-task ${index + 1} (${report.status})\n\nTask: ${report.executionGuidance}\n\nReport:\n${report.report}`,
    );
    parts.push(`## Sub-task reports\n\n${sections.join("\n\n")}`);
  }
  if (notes) parts.push(`## Assistant notes so far\n\n${notes}`);
  parts.push(`## Instruction\n\n${instruction}`);
  return parts.join("\n\n");
}

/** 收集历史中已有的 assistant 文本（去重、限量），作为无文本时的兜底。 */
function collectAssistantNotes(ctx: ReActLoopContext): string {
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const turn of ctx.history) {
    if (turn.role !== "assistant") continue;
    const text = turn.content.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    notes.push(text);
  }
  return notes.slice(-5).join("\n\n");
}

const FORCED_REPORT_INSTRUCTION = [
  "Your search budget is exhausted. Stop searching now.",
  "Write your final report now, presenting the work in the final message style defined above based ONLY on the material provided in this request (user request, sub-task reports, assistant notes). Do not call any tools.",
].join(" ");

/**
 * 发起一次无工具的强制总结调用并返回报告文本。任何失败都降级为已有文本，
 * 绝不抛错——调用方处于终态路径，不能再因报告失败而丢失全部结果。
 * instruction 允许调用方覆盖收口契约。
 */
export async function forcedFinalReport(
  ctx: ReActLoopContext,
  reason: string,
  instruction: string = FORCED_REPORT_INSTRUCTION,
): Promise<string> {
  const { text } = await forcedFinalReportWithStatus(ctx, reason, instruction);
  return text;
}

/**
 * 带产出状态的强制总结：fromModel=true 表示模型真的按指令生成了新文本，
 * 而不是失败后回退到历史过渡文本。
 */
export async function forcedFinalReportWithStatus(
  ctx: ReActLoopContext,
  reason: string,
  instruction: string = FORCED_REPORT_INSTRUCTION,
): Promise<{ text: string; fromModel: boolean }> {
  const existing = ctx.lastAssistant.trim() || collectAssistantNotes(ctx);
  const notes = ctx.lastAssistant.trim() || collectAssistantNotes(ctx);
  const signal = ctx.opts.signal ?? ctx.toolCtx?.signal;
  if (signal?.aborted) return { text: existing, fromModel: false };
  // 独立请求：仅 system + user，不携带对话历史与工具调用结果。
  const callMessages: ChatMessage[] = [
    { role: "system", content: FORCED_REPORT_SYSTEM },
    {
      role: "user",
      content: buildForcedReportUserContent(ctx, instruction, notes),
    },
  ];

  try {
    const result = await chatCompletionStream(ctx.model, callMessages, {
      // 该轮机制上不给任何工具，模型只能输出文本。
      tools: [],
      signal,
      apiKey: ctx.opts.llmApiKey,
      purpose: `react_loop#${ctx.stageId}#forced_final_report`,
      taskId: ctx.opts.sessionId,
      onDelta: (text: string) => ctx.opts.onEvent?.({ type: "assistant_delta", text }),
      onThinkingDelta: (text: string) => ctx.opts.onEvent?.({ type: "thinking_delta", text }),
    });
    if (signal?.aborted) return { text: existing, fromModel: false };
    const choice = result.choices[0];
    const text = choice?.message?.content?.trim() ?? "";
    // 报告是自由格式文本：只要非空且未被输出上限截断即视为已交付。
    if (text && choice?.finish_reason !== "length") {
      return { text, fromModel: true };
    }
  } catch (error) {
    if (signal?.aborted) {
      // 中止：保留已收集到的文本，不强行总结。
      return { text: existing, fromModel: false };
    }
    const message = error instanceof Error ? error.message : String(error);
    ctx.opts.onEvent?.({ type: "warning", message: `强制最终报告调用失败，已回退到已有文本：${message}` });
  }

  return {
    text: existing || `Explore reached the iteration limit (${reason}); no report text was produced.`,
    fromModel: false,
  };
}
