import type { Stats } from "node:fs";
import { writeEventLog } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { repairProjectInformation } from "../../project-information-repair.ts";
import {
  createProjectInformationFile,
  probeIndexedChildProjectInformation,
  probeWorkspaceProjectInformation,
  PROJECT_INFORMATION_PENDING_SECTION,
  removeV1IndexedProjectInformation,
  removeV1WorkspaceProjectInformation,
  readProjectInformationVersion,
  updateProjectInformationFile,
} from "../../project-information.ts";
import type { AgentLoopOpts } from "./types.ts";

/**
 * 进程内状态（不落 sqlite/json）：workspaceRoot → 已提示过的待补章节。
 * 起草侧不再有跨轮次数上限，此处只用于避免同一批待补章节重复提示。
 */
const partialSections = new Map<string, readonly string[]>();
const notifiedWorkspaces = new Set<string>();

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
  if (signal?.aborted || "status" in current || current.source !== version.source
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

/** 解析历史文档遗留的「待补充」哨兵小节，返回被省略的章节名；生成链路已不再写入该小节，无则返回空数组。 */
async function pendingSectionsOfWorkspace(workspaceRoot: string): Promise<string[]> {
  const version = await readProjectInformationVersion(workspaceRoot);
  if ("status" in version) return [];
  const heading = `## ${PROJECT_INFORMATION_PENDING_SECTION}`;
  const pending: string[] = [];
  let inside = false;
  for (const line of version.source.split("\n")) {
    if (line.startsWith("## ")) { inside = line === heading; continue; }
    if (!inside || !line.startsWith("- ")) continue;
    const section = /^章节「(.+?)」/u.exec(line.slice(2).trim())?.[1];
    if (section) pending.push(section);
  }
  return pending;
}

/** 测试与进程复用入口：清空已提示状态。 */
export function resetProjectInformationPreflightState(): void {
  partialSections.clear();
  notifiedWorkspaces.clear();
}

/** 本回合判定为部分完成的待补章节（消费方据此在 UI 或后续回合表达「部分成功」）。 */
export function pendingProjectInformationSections(workspaceRoot: string): readonly string[] {
  return partialSections.get(workspaceRoot) ?? [];
}

/** preflight 返回值：partial 表示总档已降级落盘但仍有待补章节。 */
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
    // 全自动：总档缺失则起草；历史文档若仍带「待补充」哨兵则判为 partial 并补写，不设跨轮次数上限。
    const writable = _canWrite && (opts.draftProjectInformation || opts.askUser);
    const { status } = writable ? await probeWorkspaceProjectInformation(opts.workspaceRoot) : { status: "skipped" as const };
    const pending = writable && status === "present" ? await pendingSectionsOfWorkspace(opts.workspaceRoot) : [];
    if (writable) {
      if ((status === "missing" || (status === "present" && pending.length)) && opts.draftProjectInformation
        && !opts.signal?.aborted) {
        // 起草是独立阶段：发自己的 stage 事件覆盖界面默认的「正在分解任务…」，思考与工具事件由起草器透传。
        const stage = { id: `project-information-${opts.turnId ?? "turn"}`, nodeType: "project_information", label: "生成项目信息" };
        opts.onEvent?.({ type: "stage_start", ...stage });
        const result = await opts.draftProjectInformation({ model, effectiveInput });
        opts.onEvent?.({ type: "stage_done", ...stage, ok: result.status === "saved" });
        if (result.status === "failed") {
          writeEventLog({ category: "stage_error", message: "项目信息未完整保存，继续使用可用资料", details: { reason: result.reason, created: result.created } });
        }
        // 生成链路已不再因规模省略内容，故起草后不再有「待补充」章节；仅历史文档可能残留。
        const degraded = result.status === "saved" ? await pendingSectionsOfWorkspace(opts.workspaceRoot) : [];
        const unresolved = result.status === "skipped" && !result.reason ? pending : [];
        const pendingSections = degraded.length ? degraded : unresolved;
        outcome = pendingSections.length ? { status: "partial", pending: pendingSections }
          : result.status === "saved" ? { status: "drafted", pending: [] }
            : result.status === "aborted" ? { status: "aborted", pending: [] }
              : { status: "failed", pending: [] };
        // 起草失败或未成稿不再静默：沿用回合 warning 事件给用户一句可见提示，不中断本轮；措辞按实际状态区分。
        if (result.status === "failed" || result.status === "skipped") {
          if (pendingSections.length && !notifiedWorkspaces.has(opts.workspaceRoot)) {
            notifiedWorkspaces.add(opts.workspaceRoot);
            opts.onEvent?.({ type: "warning",
              message: `项目信息部分生成（已落盘，待补充：${pendingSections.join("、")}），本轮继续。` });
          } else if (result.reason && !opts.signal?.aborted) {
            opts.onEvent?.({ type: "warning", message: result.status === "skipped"
              ? `项目信息已跳过自动生成（${result.reason}），本轮继续。`
              : `项目信息未能完整生成（${result.reason}），本轮继续。` });
          }
        }
      } else if (status === "present" && opts.askUser && !opts.signal?.aborted) {
        outcome = { status: pending.length ? "partial" : "present", pending };
        try {
          await autoPublishRepair(opts);
        } catch (error) {
          if (!opts.signal?.aborted) writeEventLog({ category: "stage_error", message: "项目信息修复失败，继续使用可用资料", details: { error: String(error) } });
        }
      } else if (status === "present") outcome = { status: pending.length ? "partial" : "present", pending };
    }
  } catch (error) {
    if (!opts.signal?.aborted) writeEventLog({ category: "stage_error", message: "项目信息起草失败，继续本轮", details: { error: String(error) } });
  }
  if (opts.signal?.aborted) return { ...outcome, status: "aborted" };
  if (outcome.status === "partial") partialSections.set(opts.workspaceRoot, outcome.pending);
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
