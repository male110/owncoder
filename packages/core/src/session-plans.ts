/**
 * 任务 / 检查点 / 变更管理。
 *
 * 从 index.ts (SessionOrchestrator) 拆分：Spec 任务清单的手动推进
 * （updateTask）与待定变更的 accept/undo
 * （getPendingChanges/keepAllChanges/keepChange/undoChange/rollbackCheckpoint）。
 * 这些操作只依赖会话运行时、会话绑定的项目根、索引失效与 persist，
 * 因此通过 PlansHost 桥接，编排器方法退化为委托。
 */
import type { IndexClient } from "@owncoder/index";
import type { ChatTurn } from "./harness/loop.ts";
import type { SessionRuntime } from "./session-runtime.ts";
import {
  listCheckpoints as listCheckpointMetas,
  loadCheckpoint,
  restoreCheckpointFiles,
  deleteCheckpoint,
} from "./harness/checkpoint.ts";
import { buildChangesFromCheckpoint, restoreSingleFile, type ChangeFile } from "./changes.ts";

import { isSpecTaskPath, readApprovedSpecTask, writeSpecTaskProgress, type SpecTaskRef } from "./spec-task-document.ts";
import {
  readActiveMeta,
  writeActiveMeta,
  selectNextPendingTask,
  type ActivePlanMeta,
  type TaskStatus,
} from "./plans.ts";

const ERR_NO_WORKSPACE = "请先打开项目文件夹";

/** 宿主桥：编排器向本模块提供的方法与状态（SessionOrchestrator 满足该接口）。 */
export interface PlansHost {
  rt(id?: string | null): SessionRuntime;
  rtOpt(id?: string | null): SessionRuntime | undefined;
  sessionWorkspaceRoot(sessionId?: string | null): string;
  /** 全局工作区根（this.state.workspace?.root）。 */
  workspaceRoot(): string | null;
  /** 焦点会话 ID（this.state.activeSessionId）。 */
  focusSessionId(): string | null;
  /** 全局查询索引（this.index）；用于 undo/rollback 后失效条目。 */
  index: IndexClient;
  persist(sessionId?: string, activityUpdatedAt?: string): Promise<void>;
  enqueueActivePlanUpdate<T>(update: () => Promise<T>, sessionId?: string): Promise<T>;
}

export async function updateTask(
  host: PlansHost,
  taskId: string,
  status: TaskStatus,
  result?: string,
  sessionId?: string,
  taskRef?: SpecTaskRef,
): Promise<ActivePlanMeta | null> {
  const sid = sessionId ?? host.focusSessionId();
  const root = sid ? host.sessionWorkspaceRoot(sid) : host.workspaceRoot();
  if (!root) throw new Error(ERR_NO_WORKSPACE);
  return host.enqueueActivePlanUpdate(async () => {
    const active = await readActiveMeta(root, sid ?? undefined);
    if (!active) throw new Error("没有活动任务清单");
    let meta = active;
    if (taskRef || isSpecTaskPath(active.path)) {
      if (!sid || !taskRef || taskRef.taskId !== taskId || (status !== "pending" && status !== "skipped")) {
        throw new Error("任务清单已失效或不支持此操作");
      }
      const checked = await readApprovedSpecTask(root, sid, host.rt(sid).activeTaskPath, taskRef);
      if (checked.meta.tasks.some((task) => task.status === "in_progress")) throw new Error("任务正在执行");
      if (status === "skipped" ? checked.task.status !== "pending" : !["failed", "skipped"].includes(checked.task.status)) {
        throw new Error("任务状态已变更");
      }
      meta = checked.meta;
    }
    const t = meta.tasks.find((x) => x.id === taskId);
    if (!t) throw new Error(`找不到任务 ${taskId}`);
    t.status = status;
    if (result !== undefined) t.result = result.slice(0, 400);
    if (status === "in_progress") meta.currentTaskId = taskId;
    if (meta.currentTaskId === null || meta.currentTaskId === taskId) {
      const next = selectNextPendingTask(meta.tasks);
      meta.currentTaskId = status === "completed" || status === "failed" || status === "skipped"
        ? (next?.id ?? null)
        : meta.currentTaskId;
    }
    // Keep manual progress (skip / reset) visible in the document itself, then
    // record the matching batch fingerprint.
    if (isSpecTaskPath(meta.path) && sid) meta.documentDigest = await writeSpecTaskProgress(root, sid, meta);
    await writeActiveMeta(root, meta, sid ?? undefined);
    return meta;
  }, sessionId);
}

export async function listCheckpoints(host: PlansHost): Promise<
  Array<{ id: string; createdAt: string; touched: string[]; historyLen: number }>
> {
  const root = host.workspaceRoot();
  const sessionId = host.focusSessionId();
  if (!root || !sessionId) return [];
  return listCheckpointMetas(root, sessionId);
}

export async function getPendingChanges(host: PlansHost, sessionId?: string): Promise<{
  checkpointId: string | null;
  files: ChangeFile[];
  /** True when this session had a checkpoint but it is gone from disk. */
  expired?: boolean;
}> {
  const root = sessionId ? host.sessionWorkspaceRoot(sessionId) : host.workspaceRoot();
  const r = host.rtOpt(sessionId);
  if (!root || !r || !r.lastCheckpointId) {
    return { checkpointId: null, files: [] };
  }
  const cp = await loadCheckpoint(root, r.lastCheckpointId);
  if (!cp) {
    // The checkpoint this session pointed at is no longer on disk (pruned, or
    // deleted externally). Say so instead of reporting "no pending changes",
    // which reads as "nothing to undo" and silently drops undo capability.
    console.log(
      `[checkpoint] session checkpoint ${r.lastCheckpointId} is missing; undo unavailable`,
    );
    r.lastCheckpointId = null;
    r.projectInformationMaintenance = undefined;
    return { checkpointId: null, files: [], expired: true };
  }
  const files = (await buildChangesFromCheckpoint(root, cp)).filter(
    (f) => !r.keptPaths.has(f.path),
  );
  return { checkpointId: cp.id, files };
}

function pendingMaintenance(r: SessionRuntime) {
  const maintenance = r.projectInformationMaintenance;
  return maintenance?.checkpointId === r.lastCheckpointId ? maintenance : undefined;
}

function finishMaintenance(r: SessionRuntime, maintenance: ReturnType<typeof pendingMaintenance>): void {
  if (!maintenance || r.projectInformationMaintenance !== maintenance) return;
  r.projectInformationMaintenance = undefined;
  if (maintenance.retained.size) maintenance.start(maintenance.retained);
}

/** Accept all pending file changes (keep on disk). */
export async function keepAllChanges(host: PlansHost, sessionId?: string): Promise<void> {
  const root = sessionId ? host.sessionWorkspaceRoot(sessionId) : host.workspaceRoot();
  const r = host.rtOpt(sessionId);
  if (r) {
    const maintenance = pendingMaintenance(r);
    if (maintenance) {
      const pending = await getPendingChanges(host, sessionId);
      for (const file of pending.files) maintenance.retained.add(file.path);
    }

    // 检查点使命完成：删掉它（含 git 快照 ref），不再留在磁盘上。
    if (root && r.lastCheckpointId) {
      await deleteCheckpoint(root, r.id, r.lastCheckpointId).catch(() => undefined);
    }
    r.keptPaths.clear();
    r.lastCheckpointId = null;
    await host.persist(sessionId);
    finishMaintenance(r, maintenance);
  }
}

export async function keepChange(host: PlansHost, path: string, sessionId?: string): Promise<void> {
  const root = sessionId ? host.sessionWorkspaceRoot(sessionId) : host.workspaceRoot();
  const r = host.rtOpt(sessionId);
  if (!r) return;

  const maintenance = pendingMaintenance(r);
  if (maintenance && !r.keptPaths.has(path)) maintenance.retained.add(path);
  r.keptPaths.add(path);
  const pending = await getPendingChanges(host, sessionId);
  if (pending.files.length === 0) {
    if (root && r.lastCheckpointId) {
      await deleteCheckpoint(root, r.id, r.lastCheckpointId).catch(() => undefined);
    }
    r.keptPaths.clear();
    r.lastCheckpointId = null;
    await host.persist(sessionId);
    finishMaintenance(r, maintenance);
  }
}

export async function undoChange(host: PlansHost, path: string, sessionId?: string): Promise<void> {
  const root = sessionId ? host.sessionWorkspaceRoot(sessionId) : host.workspaceRoot();
  const r = host.rtOpt(sessionId);
  if (!root || !r || !r.lastCheckpointId) throw new Error("没有可撤销的变更");
  const cp = await loadCheckpoint(root, r.lastCheckpointId);
  if (!cp) throw new Error("找不到检查点");
  const snap = cp.files.find((f) => f.path === path);
  if (!snap) throw new Error(`检查点中无文件：${path}`);
  const maintenance = pendingMaintenance(r);
  await restoreSingleFile(root, snap);
  maintenance?.retained.delete(path);
  host.index.invalidate(path);
  r.keptPaths.add(path);
  const pending = await getPendingChanges(host, sessionId);
  if (pending.files.length === 0) {
    if (root && r.lastCheckpointId) {
      await deleteCheckpoint(root, r.id, r.lastCheckpointId).catch(() => undefined);
    }
    r.keptPaths.clear();
    r.lastCheckpointId = null;
  }
  await host.persist(sessionId);
  if (pending.files.length === 0) finishMaintenance(r, maintenance);
}

/**
 * Roll back the latest (or given) turn checkpoint: restore files, history, invalidate index.
 *
 * `.owncoder/checkpoints/` is workspace-global, so target selection must be
 * session-aware: previously this picked the newest checkpoint on disk ahead of
 * the current session's own, which could restore another session's files and
 * overwrite this conversation with that session's history.
 */
export async function rollbackCheckpoint(
  host: PlansHost,
  id?: string,
  sessionId?: string,
): Promise<{ restored: string[]; checkpointId: string }> {
  const r = host.rt(sessionId);
  const root = host.sessionWorkspaceRoot(r.id);
  const activeSessionId = r.id;
  let targetId = id ?? r.lastCheckpointId ?? null;
  if (!targetId) {
    // Fall back to the newest checkpoint that belongs to this session.
    const list = await listCheckpointMetas(root, activeSessionId);
    targetId = list[0]?.id ?? null;
  }
  if (!targetId) throw new Error("没有可回滚的检查点");
  const cp = await loadCheckpoint(root, targetId);
  if (!cp) throw new Error(`找不到检查点：${targetId}`);

  const owner = cp.sessionId ?? null;
  if (owner && activeSessionId && owner !== activeSessionId) {
    throw new Error(
      `检查点 ${cp.id} 属于另一个会话，拒绝回滚（避免覆盖当前会话的文件与对话历史）。`,
    );
  }

  const restored = await restoreCheckpointFiles(root, cp);
  for (const p of restored) {
    host.index.invalidate(p);
  }
  // Only adopt the checkpoint's conversation when we can prove it is ours.
  // Legacy checkpoints carry no sessionId; restoring their files is fine, but
  // replacing the live history with a foreign one is unrecoverable.
  if (owner && activeSessionId && owner === activeSessionId) {
    r.history = (cp.history as ChatTurn[]).map((h) => ({ ...h }));
  }
  r.lastCheckpointId = null;
  r.keptPaths.clear();
  r.projectInformationMaintenance = undefined;
  // 回滚即终结：删掉这个检查点（元数据 + 快照 ref），让 git gc 回收对象。
  await deleteCheckpoint(root, activeSessionId, cp.id).catch(() => undefined);
  r.history.push({
    role: "assistant",
    content: `已回滚检查点 ${cp.id}（${restored.length} 个文件）。`,
  });
  await host.persist(sessionId);
  return { restored, checkpointId: cp.id };
}

