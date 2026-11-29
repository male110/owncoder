import type { Stats } from "node:fs";
import { writeEventLog } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { repairProjectInformation } from "../../project-information-repair.ts";
import {
  createProjectInformationFile,
  probeIndexedChildProjectInformation,
  probeWorkspaceProjectInformation,
  removeV1IndexedProjectInformation,
  removeV1WorkspaceProjectInformation,
  readProjectInformationVersion,
  updateProjectInformationFile,
} from "../../project-information.ts";
import type { AgentLoopOpts } from "./types.ts";

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameTimes(a: Stats, b: Stats): boolean {
  return a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function autoPublishRepair(opts: AgentLoopOpts): Promise<void> {
  const { workspaceRoot, signal } = opts;
  const candidate = await repairProjectInformation(workspaceRoot, signal);
  if (!candidate || signal?.aborted) return;

  const { version, directory, source } = candidate;
  const current = await readProjectInformationVersion(workspaceRoot);
  if (signal?.aborted || "status" in current || current.snapshot.updatedOn !== undefined || current.source !== version.source
    || current.root.target !== version.root.target || !sameIdentity(current.root.info, version.root.info)
    || !sameIdentity(current.file, version.file) || !sameTimes(current.file, version.file)
    || current.file.size !== version.file.size) return;

  const probe = await probeIndexedChildProjectInformation(workspaceRoot, directory);
  if (signal?.aborted || (probe.status !== "directory-missing" && probe.status !== "child-missing")
    || probe.root.target !== version.root.target || !sameIdentity(probe.root.info, version.root.info)) return;

  if (candidate.kind === "remove-index" && probe.status === "directory-missing") {
    await updateProjectInformationFile(workspaceRoot, version, source, signal);
  } else if (candidate.kind === "create-child" && probe.status === "child-missing") {
    const { identity } = candidate.childScope;
    if (!sameIdentity(probe.identity, identity) || !sameTimes(probe.identity, identity)) return;
    await createProjectInformationFile(workspaceRoot, version.root, source, signal, candidate.childScope);
  }
}

/** 新档不再维护待补章节状态；暂保留原接口。 */
export function resetProjectInformationPreflightState(): void {}

export function pendingProjectInformationSections(_workspaceRoot: string): readonly string[] {
  return [];
}

export type PreflightOutcome = {
  status: "drafted" | "partial" | "present" | "skipped" | "failed" | "aborted";
  pending: readonly string[];
};

export async function prepareTurnProjectInformation(
  opts: AgentLoopOpts,
  model: ModelRef,
  _canWrite: boolean,
): Promise<PreflightOutcome> {
  const idle: PreflightOutcome = { status: "skipped", pending: [] };
  if (opts.leanPipeline || opts.exploreLoop || opts.signal?.aborted) return idle;
  const effectiveInput = opts.userMessage;
  let outcome = idle;
  try {
    if (_canWrite && !opts.signal?.aborted) {
      const cleanup = await removeV1IndexedProjectInformation(opts.workspaceRoot, _canWrite, opts.signal);
      if (cleanup !== "deleted" && cleanup !== "unchanged" && cleanup !== "readonly" && !opts.signal?.aborted) {
        writeEventLog({ category: "stage_error", message: "旧版项目信息清理失败，继续本轮", details: { reason: cleanup.reason } });
      }
      const version = await readProjectInformationVersion(opts.workspaceRoot);
      if (!("status" in version)) {
        for (const { directory } of version.snapshot.visibleIndex) {
          if (opts.signal?.aborted) break;
          const result = await removeV1WorkspaceProjectInformation(opts.workspaceRoot, true, opts.signal, directory);
          if (typeof result !== "string" && result.status !== "missing") {
            writeEventLog({ category: "stage_error", message: "旧版子项目资料清理失败", details: { directory, reason: result.reason } });
          }
        }
      }
    }
    // 只有真正缺失的总档才起草；现有档案省略章节不触发补写。
    const writable = _canWrite && (opts.draftProjectInformation || opts.askUser);
    const { status } = writable ? await probeWorkspaceProjectInformation(opts.workspaceRoot) : { status: "skipped" as const };
    if (writable) {
      if (status === "missing" && opts.draftProjectInformation && !opts.signal?.aborted) {
        // 起草是独立阶段：发自己的 stage 事件覆盖界面默认的「正在分解任务…」，思考与工具事件由起草器透传。
        const stage = { id: `project-information-${opts.turnId ?? "turn"}`, nodeType: "project_information", label: "生成项目信息" };
        opts.onEvent?.({ type: "stage_start", ...stage });
        const result = await opts.draftProjectInformation({ model, effectiveInput });
        opts.onEvent?.({ type: "stage_done", ...stage, ok: result.status === "saved" });
        if (result.status === "failed") {
          writeEventLog({ category: "stage_error", message: "项目信息未完整保存，继续使用可用资料", details: { reason: result.reason, created: result.created } });
        }
        outcome = { status: result.status === "saved" ? "drafted" : result.status === "aborted" ? "aborted" : "failed", pending: [] };
        if ((result.status === "failed" || result.status === "skipped") && result.reason && !opts.signal?.aborted) {
          opts.onEvent?.({ type: "warning", message: result.status === "skipped"
            ? `项目信息已跳过自动生成（${result.reason}），本轮继续。`
            : `项目信息未能完整生成（${result.reason}），本轮继续。` });
        }
      } else if (status === "present" && opts.askUser && !opts.signal?.aborted) {
        outcome = { status: "present", pending: [] };
        try {
          await autoPublishRepair(opts);
        } catch (error) {
          if (!opts.signal?.aborted) writeEventLog({ category: "stage_error", message: "项目信息修复失败，继续使用可用资料", details: { error: String(error) } });
        }
      } else if (status === "present") outcome = { status: "present", pending: [] };
    }
  } catch (error) {
    if (!opts.signal?.aborted) writeEventLog({ category: "stage_error", message: "项目信息起草失败，继续本轮", details: { error: String(error) } });
  }
  if (opts.signal?.aborted) return { ...outcome, status: "aborted" };
  try {
    opts.projectInformationSnapshot = await opts.loadProjectInformationSnapshot?.();
    const snapshot = opts.projectInformationSnapshot;
    if (snapshot && snapshot.status !== "available" && snapshot.status !== "missing") {
      writeEventLog({ category: "stage_error", message: "总项目信息不可用，省略该段", details: { reason: snapshot.reason } });
    }
  } catch (error) {
    opts.projectInformationSnapshot = undefined;
    if (!opts.signal?.aborted) writeEventLog({ category: "stage_error", message: "总项目信息读取失败，省略该段", details: { error: String(error) } });
  }
  return outcome;
}
