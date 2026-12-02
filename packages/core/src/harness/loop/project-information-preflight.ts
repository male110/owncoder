import type { Stats } from "node:fs";
import type { ModelRef } from "@owncoder/settings";
import { repairProjectInformation } from "../../project-information-repair.ts";
import {
  createProjectInformationFile,
  isProjectInformationCoolingDown,
  PROJECT_INFORMATION_FILE,
  probeIndexedChildProjectInformation,
  probeWorkspaceProjectInformation,
  removeV1IndexedProjectInformation,
  removeV1WorkspaceProjectInformation,
  readProjectInformationVersion,
  recordProjectInformationFailure,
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
  if (signal?.aborted || !("root" in probe)
    || probe.root.target !== version.root.target || !sameIdentity(probe.root.info, version.root.info)) return;

  if (candidate.kind === "remove-index" && probe.status === "directory-missing") {
    await updateProjectInformationFile(workspaceRoot, version, source, signal);
  } else if (candidate.kind === "create-child" && "identity" in probe) {
    const { identity } = candidate.childScope;
    if (!sameIdentity(probe.identity, identity) || !sameTimes(probe.identity, identity)) return;
    if (await isProjectInformationCoolingDown(workspaceRoot, candidate.targetPath) || signal?.aborted) return;
    if (probe.status === "child-probe-failed") {
      await recordProjectInformationFailure(workspaceRoot, candidate.targetPath);
      return;
    }
    try {
      await createProjectInformationFile(workspaceRoot, version.root, source, signal, candidate.childScope);
    } catch {
      if (!signal?.aborted) await recordProjectInformationFailure(workspaceRoot, candidate.targetPath);
    }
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
      if (typeof cleanup !== "string" && cleanup.status !== "missing" && !opts.signal?.aborted) {
        console.warn("旧版项目信息清理失败，继续本轮：", cleanup.reason);
      }
      const version = await readProjectInformationVersion(opts.workspaceRoot);
      if (!("status" in version)) {
        for (const { directory } of version.snapshot.visibleIndex) {
          if (opts.signal?.aborted) break;
          const result = await removeV1WorkspaceProjectInformation(opts.workspaceRoot, true, opts.signal, directory);
          if (typeof result !== "string" && result.status !== "missing") {
            console.warn("旧版子项目资料清理失败，继续本轮：", directory, result.reason);
          }
        }
      }
    }
    // 只有真正缺失的总档才起草；现有档案省略章节不触发补写。
    const writable = _canWrite && (opts.draftProjectInformation || opts.askUser);
    const probe = writable ? await probeWorkspaceProjectInformation(opts.workspaceRoot) : { status: "skipped" as const };
    const { status } = probe;
    if (writable) {
      if (status === "missing" && opts.draftProjectInformation
        && !(await isProjectInformationCoolingDown(opts.workspaceRoot, PROJECT_INFORMATION_FILE)) && !opts.signal?.aborted) {
        // 命中冷却时不进入生成阶段，避免界面短暂显示正在生成。
        const stage = { id: `project-information-${opts.turnId ?? "turn"}`, nodeType: "project_information", label: "生成项目信息" };
        opts.onEvent?.({ type: "stage_start", ...stage });
        try {
          const result = await opts.draftProjectInformation({ model, effectiveInput });
          outcome = { status: result.status === "saved" ? "drafted" : result.status, pending: [] };
          if (result.status === "failed" && !opts.signal?.aborted
            && !(await isProjectInformationCoolingDown(opts.workspaceRoot, PROJECT_INFORMATION_FILE))) {
            await recordProjectInformationFailure(opts.workspaceRoot, PROJECT_INFORMATION_FILE);
          }
        } catch {
          outcome = { status: "failed", pending: [] };
          if (!opts.signal?.aborted) await recordProjectInformationFailure(opts.workspaceRoot, PROJECT_INFORMATION_FILE);
        } finally {
          opts.onEvent?.({ type: "stage_done", ...stage, ...(outcome.status === "drafted" ? { ok: true } : {}) });
        }
      } else if ("probeFailed" in probe && probe.probeFailed && opts.draftProjectInformation
        && !(await isProjectInformationCoolingDown(opts.workspaceRoot, PROJECT_INFORMATION_FILE)) && !opts.signal?.aborted) {
        await recordProjectInformationFailure(opts.workspaceRoot, PROJECT_INFORMATION_FILE);
        outcome = { status: "failed", pending: [] };
      } else if (status === "present" && opts.askUser && !opts.signal?.aborted) {
        outcome = { status: "present", pending: [] };
        try {
          await autoPublishRepair(opts);
        } catch (error) {
          if (!opts.signal?.aborted) console.warn("项目信息修复失败，继续使用可用资料：", error);
        }
      } else if (status === "present") outcome = { status: "present", pending: [] };
    }
  } catch { /* 项目信息预检失败时仍继续本轮。 */ }
  if (opts.signal?.aborted) return { ...outcome, status: "aborted" };
  try {
    opts.projectInformationSnapshot = await opts.loadProjectInformationSnapshot?.();
    const snapshot = opts.projectInformationSnapshot;
    if (snapshot && snapshot.status !== "available" && snapshot.status !== "missing") {
      console.warn("总项目信息不可用，省略该段：", snapshot.reason);
    }
  } catch (error) {
    opts.projectInformationSnapshot = undefined;
    if (!opts.signal?.aborted) console.warn("总项目信息读取失败，省略该段：", error);
  }
  return outcome;
}
