/**
 * Verification stage handlers (verify and post_verify).
 *
 * The verify handler marks which node should be used for LLM verification (deferred
 * to loop.ts). The post_verify handler runs execution-grounded verification like
 * syntax checks without LLM involvement.
 */

import { writeEventLog, type ChatMessage } from "@owncoder/llm";
import type { Tracer } from "../../observability.ts";
import type { ToolContext } from "../../execute.ts";
import { VerificationEngine } from "../../verification.ts";
import type { MemoryManager } from "../../memory.ts";
import { emitStage } from "../stages.ts";
import type { AgentLoopOpts } from "../types.ts";
import {
  applyTaskEvent,
  formatVerificationFailureNotice,
  normalizeVerificationResult,
  type TaskRunState,
  type VerificationResult,
} from "../../../task-run.ts";
import type { SchedulerState, StageHandler } from "./types.ts";

type PostVerifySchedulerState = Pick<
  SchedulerState,
  "taskRunState" | "postVerifyFailed" | "postVerifyWarning" | "successRejected" | "blocked" | "blockedReason" | "lastAssistant"
>;

/**
 * post_verify 未通过的收口。
 * - 有改动落盘（hasDiskChanges）：只记警告，phase 收口 completed，不 blocked/successRejected
 * - 无落盘：保持原硬失败语义（failed + successRejected/blocked），禁止成功返回
 */
export function sealPostVerifyFailure(
  schedulerState: PostVerifySchedulerState,
  result: VerificationResult,
  reason?: string,
  hasDiskChanges?: boolean,
): void {
  const normalized = normalizeVerificationResult(result);
  const detail =
    reason?.trim() ||
    normalized.summary?.trim() ||
    "post_verify 验证未通过";
  schedulerState.postVerifyFailed = true;
  if (hasDiskChanges) {
    schedulerState.postVerifyWarning = detail;
  } else {
    schedulerState.successRejected = true;
    schedulerState.blocked = true;
    schedulerState.blockedReason = detail;
  }
  const terminalReason = hasDiskChanges
    ? `验证未通过（改动已落盘，任务按完成处理，请修复后复核）：${detail}`
    : detail;

  if (schedulerState.taskRunState) {
    let next: TaskRunState = applyTaskEvent(schedulerState.taskRunState, {
      type: "verification_completed",
      taskId: schedulerState.taskRunState.taskId,
      result: normalized,
    });
    next = applyTaskEvent(next, {
      type: "phase_changed",
      taskId: next.taskId,
      phase: hasDiskChanges ? "completed" : "failed",
      reason: terminalReason,
    });
    schedulerState.taskRunState = next;
    const notice = formatVerificationFailureNotice(next);
    if (notice && schedulerState.lastAssistant !== undefined) {
      const current = schedulerState.lastAssistant?.trim() ?? "";
      schedulerState.lastAssistant = current ? `${current}\n\n${notice}` : notice;
    }
  }
}

// ── Post Verify Implementation ─────────────────────────────────────

export async function runPostVerify(
  opts: AgentLoopOpts,
  toolCtx: ToolContext,
  messages: ChatMessage[],
  memory: MemoryManager,
  tracer: Tracer,
  schedulerState?: PostVerifySchedulerState,
): Promise<"passed" | "failed" | "skipped"> {
  const timingContext = `sid=${opts.sessionId ?? "unknown"}`;
  const started = performance.now();
  if (opts.enableVerification === false || opts.mode !== "agent" || !toolCtx.touchedPaths?.length) {
    const reason = opts.enableVerification === false ? "disabled" : opts.mode !== "agent" ? "mode" : "no_changed_files";
    console.log(`[post_verify] ${timingContext} status=skipped duration=${Math.round(performance.now() - started)}ms reason=${reason}`);
    return "skipped";
  }

  console.log(`[post_verify] ${timingContext} start files=${toolCtx.touchedPaths.length}`);
  let status = "error";
  const verifSpanId = tracer.startSpan("post_verification", "verification");
  try {
    const changes = toolCtx.projectInformationChanges;
    const verifiedCommands: Promise<void>[] = [];
    const verifier = new VerificationEngine(opts.workspaceRoot, {
      timingContext,
      onSuccessfulCommand: changes ? (command) => { verifiedCommands.push(changes.recordVerification(command)); } : undefined,
    });
    const verifResult = normalizeVerificationResult(
      await verifier.verify(toolCtx.touchedPaths ?? []),
    );
    await Promise.all(verifiedCommands);
    status = verifResult.passed ? "passed" : "failed";
    if (verifResult.passed) {
      if (schedulerState?.taskRunState) {
        const current = schedulerState.taskRunState;
        const verified = applyTaskEvent(current, {
          type: "verification_completed",
          taskId: current.taskId,
          result: verifResult,
        });
        schedulerState.taskRunState = current.phase === "completed"
          ? applyTaskEvent(verified, { type: "phase_changed", taskId: current.taskId, phase: "completed", reason: "completed" })
          : verified;
      }
      tracer.endSpan(verifSpanId, "ok");
      opts.onEvent?.({
        type: "verification_result",
        passed: true,
        summary: verifResult.summary,
      });
      return "passed";
    }

    if (schedulerState) {
      // 能走到这里说明 touchedPaths 非空（L79 已守卫）：改动确已落盘，只警告不判失败。
      sealPostVerifyFailure(schedulerState, verifResult, undefined, true);
    }
    tracer.endSpan(verifSpanId, "error");
    opts.onEvent?.({
      type: "verification_result",
      passed: false,
      summary: verifResult.summary,
    });
    const failedChecks = verifResult.checks
      .filter((c) => c.blocking !== false && !c.passed && !c.skipped)
      .map((c) => `- ${c.name} (${c.errors.length} errors)`)
      .join("\n");
    const errorDetail = verifResult.checks
      .filter((c) => c.blocking !== false && !c.passed && !c.skipped)
      .flatMap((c) => c.errors.slice(0, 3))
      .map((e) => `- \`${e.file ?? "?"}:${e.line ?? "?"}\` ${e.message}`)
      .join("\n");
    messages.push({
      role: "system",
      content:
        `## 📋 Final Verification Report\n` +
        `❌ ${verifResult.checks.filter((c) => c.blocking !== false && !c.passed && !c.skipped).length} checks failed\n\n` +
        `### Failed checks\n${failedChecks}\n\n` +
        `### Error details\n${errorDetail}\n\n` +
        `### Suggestions\n${verifResult.suggestions.slice(0, 5).join("\n")}`,
    });
    memory.addError(
      "post_verification_failed",
      verifResult.summary,
      verifResult.suggestions.join("; "),
    );
  } catch (e) {
    status = "error";
    tracer.endSpan(verifSpanId, "error");
    const msg = e instanceof Error ? e.message : String(e);
    writeEventLog({
      category: "verify",
      message: `post_verify 验证执行异常: ${msg}`,
      details: {
        sessionId: opts.sessionId,
        error: msg,
        stack: e instanceof Error ? e.stack : undefined,
      },
    });
    const result: VerificationResult = {
      status: "failed",
      passed: false,
      checks: [{
        name: "post_verify",
        type: "execution",
        status: "failed",
        passed: false,
        output: msg,
        duration: 0,
        errors: [{ message: msg, severity: "error" }],
        blocking: true,
        skipped: false,
        source: "post_verify",
      }],
      summary: `post_verify 执行异常: ${msg}`,
      suggestions: [],
    };
    if (schedulerState) {
      sealPostVerifyFailure(schedulerState, result, `post_verify 执行异常: ${msg}`, true);
    }
    memory.addError("verification_error", msg, "");
  } finally {
    console.log(`[post_verify] ${timingContext} status=${status} duration=${Math.round(performance.now() - started)}ms`);
  }
  return "failed";
}

// ── Stage Handlers ──────────────────────────────────────────────────

/**
 * verify: per-node marker only. The actual LLM verification report is deferred
 * to the single endpoint in `loop.ts` so that one pipeline containing N verify
 * nodes triggers exactly ONE `chatCompletionStream` call. The first verify node
 * is kept so the endpoint can resolve the model + prompt config the same way
 * the previous per-node call would have.
 */
export const verifyHandler: StageHandler = {
  async run(ctx) {
    const { opts, state, node } = ctx;
    emitStage(opts.onEvent, "start", node);
    if (state.verifyNodeForReport === null) {
      state.verifyNodeForReport = node;
    }
    emitStage(opts.onEvent, "done", node);
  },
};

/** post_verify: execution-grounded verification (syntax checks, no LLM). */
export const postVerifyHandler: StageHandler = {
  async run(ctx) {
    const { opts, toolCtx, messages, memory, tracer, node, state } = ctx;
    emitStage(opts.onEvent, "start", node);
    await runPostVerify(opts, toolCtx, messages, memory, tracer, state);
    emitStage(opts.onEvent, "done", node);
  },
};
