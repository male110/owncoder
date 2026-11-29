import type { ToolDef } from "@owncoder/llm";
import type { AgentLoopOpts } from "./types.ts";

export const SPEC_TASK_OUTCOME_TOOL = "submit_task_outcome";
export const SPEC_TASK_OUTCOME_TOOL_DEF: ToolDef = {
  type: "function",
  function: {
    name: SPEC_TASK_OUTCOME_TOOL,
        description: "End this single Spec task. Submit completed only after meeting its acceptance criteria and running relevant checks; submit partial when only part of the acceptance criteria is met; submit failed when the task could not be completed. Use report_blocker instead when user action is needed.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["completed", "partial", "failed"] },
        result: { type: "string", description: "State the outcome in at most one or two sentences in Markdown (inline code for paths, commands and identifiers); answer for questions, done/not-done for changes; no changed-file or symbol lists, test counts, commands, command output, or execution process." },
      },
      required: ["status", "result"],
      additionalProperties: false,
    },
  },
};

export const SPEC_TASK_WORKFLOW_TOOLS = new Set([
  "add_tasks",
]);

export const SPEC_TASK_REPORT_REQUIRED = "The selected Spec task ended without a structured outcome. No completion was recorded.";

export function selectedSpecTask(opts: AgentLoopOpts) {
  const task = opts.activeTasks?.length === 1 ? opts.activeTasks[0] : undefined;
  return opts.mode === "agent" && !opts.readOnly && !opts.exploreLoop
    && task && opts.currentTaskId && task.id === opts.currentTaskId
    && (task.status === "pending" || task.status === "in_progress" || task.status === "partial")
    ? task : undefined;
}

export type SpecTaskReport = { status: "completed" | "partial" | "failed"; result: string };
export type SpecTaskSubmission = SpecTaskReport & { requiresVerification: boolean };

export function parseSpecTaskSubmission(raw: string): SpecTaskReport | undefined {
  try {
    const { status, result, ...extra } = JSON.parse(raw);
    if (Object.keys(extra).length === 0 && (status === "completed" || status === "partial" || status === "failed")
      && typeof result === "string" && result.trim()) return { status, result: result.trim() };
  } catch {
    // Do not repair malformed terminal submissions.
  }
  return undefined;
}
