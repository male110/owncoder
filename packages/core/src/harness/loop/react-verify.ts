/**
 * Verify 阶段：单次 LLM 校验报告。
 *
 * 从 react.ts 拆分。Verify 报告是轮次结束时（所有 verify 节点完成后）
 * 发出的单次 LLM 调用，由端点统一执行并将 `### Verification` 段落
 * 追加到最终 assistantText。该调用是**独立请求**：不带对话历史与工具
 * 调用结果，只含系统提示词、用户输入、各子任务报告与待校验输出。
 */
import { assertLlmAuth, chatCompletionStream, type ChatMessage } from "@owncoder/llm";
import type { PipelineNode } from "@owncoder/settings";
import { resolveStageModel } from "./stages.ts";
import { normalizeUsage, type Tracer } from "../observability.ts";
import type { TaskReport } from "./task-reports.ts";
import type { AgentLoopOpts, ChatTurn } from "./types.ts";

export const DEFAULT_VERIFY_PROMPT =
  "Audit the completed work against the user request using ONLY the material provided in this request: the user request, the sub-task reports (if any), and the assistant output to verify. " +
  "You have no access to the prior chat transcript or tool output; do not assume anything beyond the provided material and say so under Gaps when evidence is insufficient. " +
  "Write your report in Markdown with this structure:\n" +
  "## Verdict\n" +
  "One of: **Verified**, **Partially verified**, or **Not verified**.\n" +
  "## Gaps\n" +
  "Bullets describing anything missing, unverified, or risky; write `None` when there are no gaps.";

/** 拼装独立请求的素材：用户输入、各子任务报告、待校验输出。 */
function buildVerifyUserContent(
  userMessage: string,
  taskReports: readonly TaskReport[],
  verifyOutput: string,
): string {
  const parts: string[] = [`## User request\n\n${userMessage}`];
  const reports = taskReports.filter((report) => report.report.trim());
  if (reports.length > 0) {
    const sections = reports.map(
      (report, index) =>
        `### Sub-task ${index + 1} (${report.status})\n\nTask: ${report.executionGuidance}\n\nReport:\n${report.report}`,
    );
    parts.push(`## Sub-task reports\n\n${sections.join("\n\n")}`);
  }
  parts.push(`## Assistant output to verify\n\nVerify the work so far. Last assistant output:\n\n${verifyOutput}`);
  return parts.join("\n\n");
}

export async function runVerifyReport(
  opts: AgentLoopOpts,
  verifyNode: PipelineNode,
  assistantText: string,
  tracer?: Tracer,
  taskReports: readonly TaskReport[] = [],
): Promise<string> {
  const verifyModel = resolveStageModel(opts.workflow, opts.mode, verifyNode);
  assertLlmAuth(verifyModel, opts.llmApiKey);
  const verifyPrompt = verifyNode.prompt?.trim() || DEFAULT_VERIFY_PROMPT;

  const verifyOutput = assistantText;

  // 独立请求：仅 system + user，不携带对话历史与工具调用结果。
  const verifyMessages: ChatMessage[] = [
    { role: "system", content: `## Verify stage\n${verifyPrompt}` },
    {
      role: "user",
      content: buildVerifyUserContent(opts.userMessage, taskReports, verifyOutput),
    },
  ];
  const response = await chatCompletionStream(verifyModel, verifyMessages, {
    signal: opts.signal,
    apiKey: opts.llmApiKey,
    purpose: `verify_report#${verifyNode.id}`,
    taskId: opts.sessionId,
    onDelta: (text: string) => opts.onEvent?.({ type: "assistant_delta", text }),
    thinking: { effort: "none" },
  });
  const content = response.choices[0]!.message.content ?? "";
  if (tracer) {
    const usage = normalizeUsage(
      response.usage,
      verifyMessages.map((message) => String(message.content ?? "")).join("\n"),
      content,
    );
    tracer.recordTokenUsage(usage.promptTokens, usage.completionTokens);
  }
  return content;
}

/**
 * Merge a verification paragraph into the final assistantText and reflect it
 * back into history so persistence keeps the merged version. Used by the
 * single endpoint after all stages have run.
 */
export function mergeVerificationIntoAssistant(
  assistantText: string,
  verifyText: string,
  history: ChatTurn[],
): string {
  if (!verifyText.trim()) return assistantText;
  const combined = `${assistantText.trim()}\n\n---\n### Verification\n${verifyText.trim()}`;
  const last = history[history.length - 1];
  if (last?.role === "assistant") {
    last.content = combined;
  } else {
    history.push({ role: "assistant", content: combined });
  }
  return combined;
}
