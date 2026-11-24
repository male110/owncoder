import type { ToolDef } from "@owncoder/llm";
import { isPlannerPlanPath, type TaskItem } from "../../plans.ts";
import { normalizeVerificationResult, type VerificationResult } from "../../task-run.ts";
import type { AgentLoopOpts } from "./types.ts";

export const PLAN_TASK_OUTCOME_TOOL = "submit_plan_task_outcome";
export const PLAN_TASK_OUTCOME_TOOL_DEF: ToolDef = {
  type: "function",
  function: {
    name: PLAN_TASK_OUTCOME_TOOL,
    description: "提交当前获批 Planner 任务的终态。写入并通过全部本任务验收后提交 completed；未达成成果或必需检查未通过时提交 failed；需要用户介入时改用 report_blocker。不要在同一响应中提交其他工具调用。",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "当前任务提示中的 ID。" },
        status: { type: "string", enum: ["completed", "failed"] },
        result: { type: "string", description: "已落盘的成果或未达到的验收项和原因。" },
        verification: { type: "string", description: "完成时必填：逐项说明要求内验证的实际操作和通过证据；仅可记录实际观察到的结果。" },
        existingFailures: { type: "string", description: "可选：额外检查的既有失败、基线复现证据及与当前验收无关的理由。不得放入必需检查的失败。" },
      },
      required: ["taskId", "status", "result"],
      additionalProperties: false,
    },
  },
};

export function usesPlanTaskOutcome(opts: Pick<AgentLoopOpts, "mode" | "activePlan" | "readOnly" | "singleSpecTask">): boolean {
  return opts.mode === "agent" && !!opts.activePlan && isPlannerPlanPath(opts.activePlan.path) && !opts.readOnly && !opts.singleSpecTask;
}

export function hasCompletedPlanTaskOutcome(task: TaskItem): boolean {
  const outcome = task.planTaskOutcome;
  return task.status === "completed" && !!task.result?.trim() && outcome?.submittedStatus === "completed"
    && !!outcome.result.trim() && !!outcome.verification?.trim() && !outcome.gateFailure;
}

export function missingPlanTaskOutcome(taskId: string): string {
  return `任务结果协议错误（${taskId}）：执行器未收到合法的 ${PLAN_TASK_OUTCOME_TOOL} 结果，未记录任务终态。`;
}

export type PlanTaskOutcome = { status: "completed" | "failed"; report: string; submission?: NonNullable<TaskItem["planTaskOutcome"]> };

export function parsePlanTaskOutcome(raw: string, currentId: string): PlanTaskOutcome | undefined {
  try {
    const { taskId, status, result, verification, existingFailures, ...extra } = JSON.parse(raw);
    if (taskId !== currentId || (status !== "completed" && status !== "failed") || Object.keys(extra).length
      || typeof result !== "string" || !result.trim()
      || (verification !== undefined && (typeof verification !== "string" || !verification.trim()))
      || (status === "completed" && !verification)
      || (existingFailures !== undefined && (typeof existingFailures !== "string" || !existingFailures.trim()))) return undefined;
    const submission = { submittedStatus: status, result: result.trim(),
      ...(verification ? { verification: verification.trim() } : {}),
      ...(existingFailures ? { existingFailures: existingFailures.trim() } : {}),
    };
    return { status, submission, report: [submission.result, verification && `验收证据：${submission.verification}`,
      existingFailures && `非门禁的既有失败：${submission.existingFailures}`].filter(Boolean).join("\n\n") };
  } catch {
    return undefined;
  }
}

export function checkPlanTaskOutcome(
  outcome: PlanTaskOutcome,
  task: TaskItem,
  commandExits: ReadonlyMap<string, number> | undefined,
  automatic: VerificationResult | undefined,
  needsAutomaticEvidence: boolean,
  automaticError: string | undefined,
): { outcome: PlanTaskOutcome; verification?: VerificationResult } {
  if (outcome.status !== "completed") return { outcome };
  const reject = (reason: string) => ({ outcome: {
    status: "failed" as const,
    report: `${outcome.report}\n\n${reason}`,
    ...(outcome.submission ? { submission: { ...outcome.submission, gateFailure: reason } } : {}),
  } });
  const commands = task.verificationCommands ?? [];
  const unverified = commands.flatMap((command) => {
    const exit = commandExits?.get(command);
    return exit === 0 ? [] : [`${command}（${exit === undefined ? "未取得当前任务的前台执行证据" : `退出码 ${exit}`}）`];
  });
  if (unverified.length) return reject(`规定的验收命令未通过：\n${unverified.join("\n")}`);
  if (automaticError || automatic?.checks.some((check) => !check.skipped && check.blocking && !check.passed)) {
    return reject(`相关自动验证门禁未通过：${automaticError || automatic?.summary || "存在阻断性检查失败"}`);
  }
  if (!commands.length) {
    if (needsAutomaticEvidence && (!automatic?.passed || !automatic.checks.some((check) =>
      check.passed && !check.skipped && check.type !== "semantic_diff"))) {
      return reject("相关自动验证门禁未通过：本任务有改动但未取得通过的机器验证证据。");
    }
    return { outcome };
  }
  const verification = normalizeVerificationResult({
    checks: [...(automatic?.checks ?? []), ...commands.map((command) => ({
      name: command, type: "execution" as const, status: "passed" as const, passed: true,
      duration: 0, errors: [], output: "退出码 0", source: "bash",
    }))], status: "passed", passed: true, summary: "计划要求的验收命令已通过", suggestions: [],
  });
  return { outcome, verification };
}
