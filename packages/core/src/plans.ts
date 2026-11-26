import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";

export type TaskStatus = "pending" | "in_progress" | "partial" | "completed" | "failed" | "skipped";

/**
 * 任务失败的类别（仅用于汇总标注，不再影响调度）：
 * - verification：仅验证/测试未通过，实现已产出；
 * - implementation：其它失败（无法完成、被阻塞等）。
 * 两类失败都视为依赖已满足，不阻断后继任务——失败明细经上游接力包带给下游。
 */
export type TaskFailureKind = "verification" | "implementation";

/** 任务的终态是否满足后继任务的依赖：completed/skipped/failed（失败不阻断后继，明细随接力包下发）。 */
export function isDependencySatisfied(task: TaskItem): boolean {
  return task.status === "completed"
    || task.status === "skipped"
    || task.status === "failed";
}

/** Checkbox markers recognized in task documents. */
const CHECKBOX_PATTERN = "[ xX\\-/]";
/** One checkbox task line: `- [ ] …`, `1. [x] …`, `- [-] …`, `- [/] …`. */
const TASK_CHECKBOX_LINE = new RegExp(`^\\s*(?:[-*]|\\d+[.、)])\\s+\\[(${CHECKBOX_PATTERN})\\]\\s+(.+)$`);
/** Same line split as (bullet prefix, marker, rest) so only the marker is rewritten. */
const TASK_CHECKBOX_PARTS = new RegExp(`^(\\s*(?:[-*]|\\d+[.、)])\\s+)\\[(${CHECKBOX_PATTERN})\\](\\s.*)?$`);

/**
 * Map a checkbox marker to a task status so execution progress survives in the
 * document itself: `[ ]` pending, `[/]` partial, `[x]` completed, `[-]` failed.
 */
export function taskStatusFromCheckbox(marker: string): TaskStatus {
  switch (marker.toLowerCase()) {
    case "x": return "completed";
    case "-": return "failed";
    case "/": return "partial";
    default: return "pending";
  }
}

/** Inverse of {@link taskStatusFromCheckbox}; skipped tasks stay unchecked. */
export function checkboxFromTaskStatus(status: TaskStatus): string {
  switch (status) {
    case "completed": return "x";
    case "failed": return "-";
    case "in_progress":
    case "partial": return "/";
    default: return " ";
  }
}

/**
 * Reset every task checkbox to unchecked, keeping the rest of the document
 * untouched. Used to fingerprint a task document: execution progress is stored
 * in the document, so the same batch must stay valid across its own updates.
 */
export function normalizeTaskCheckboxes(content: string): string {
  let fence: string | undefined;
  return content.split(/\r?\n/).map((line) => {
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      return line;
    }
    if (marker) { fence = marker[1]; return line; }
    const parts = line.match(TASK_CHECKBOX_PARTS);
    return parts ? `${parts[1]}[ ]${parts[3] ?? ""}` : line;
  }).join("\n");
}

/**
 * Fingerprint of a task document for batch approval. Progress markers are
 * normalized away so writing progress never invalidates the running batch,
 * while any edit to task text, order or fields still does.
 */
export function taskDocumentDigest(content: string): string {
  return createHash("sha256").update(normalizeTaskCheckboxes(content)).digest("hex");
}

export interface TaskEvidence {
  needId: string;
  summary: string;
  /** Evidence kind: source proves content; navigation only identifies a location. */
  kind?: "source" | "navigation";
  /** Exact, redacted source lines reconstructed from the verified evidence range. */
  excerpt?: string;
  /** Canonical workspace-relative path returned by a successful read_file call. */
  path?: string;
  symbol?: string;
  /** Exact returned read range that grounds this evidence. */
  startLine?: number;
  endLine?: number;
  /** SHA-256 of the full source text returned by read_file. */
  sourceHash?: string;
}

/**
 * 当前子任务可直接复用的相关历史（自由文本）。
 * 可承载已读文件摘录、先前结论、约束、对话事实等，不限于 files 对象。
 */
export type TaskRelevantHistory = string;

function formatRelevantFileBlock(file: {
  path: string;
  content: string;
  startLine?: number;
  endLine?: number;
  note?: string;
}): string {
  const range = file.startLine && file.endLine
    ? ` L${file.startLine}-${file.endLine}`
    : file.startLine
      ? ` L${file.startLine}`
      : "";
  const lines = [`### ${file.path}${range}`];
  if (file.note) lines.push(`note: ${file.note}`);
  lines.push("```", file.content, "```");
  return lines.join("\n");
}

/**
 * 解析 relevantHistory：新格式为字符串；旧 `{ files: [...] }` 对象会转成同等文本，便于兼容已落盘计划。
 */
export function normalizeRelevantHistory(value: unknown): TaskRelevantHistory | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const raw = value as { files?: unknown };
  if (!Array.isArray(raw.files)) return undefined;
  const blocks: string[] = [];
  for (const item of raw.files) {
    if (!item || typeof item !== "object") continue;
    const file = item as Record<string, unknown>;
    const path = typeof file.path === "string" ? file.path.trim() : "";
    const content = typeof file.content === "string" ? file.content : "";
    if (!path || !content) continue;
    blocks.push(formatRelevantFileBlock({
      path,
      content,
      startLine: typeof file.startLine === "number" ? file.startLine : undefined,
      endLine: typeof file.endLine === "number" ? file.endLine : undefined,
      note: typeof file.note === "string" ? file.note.trim() || undefined : undefined,
    }));
  }
  return blocks.length > 0 ? blocks.join("\n\n") : undefined;
}

export interface TaskItem {
  id: string;
  /** 1-based line in the approved Spec task document. */
  sourceLine?: number;
  /** 执行指引：指导下属如何完成该任务（关键入口、注意点、建议验证方式）。 */
  executionGuidance: string;
  /** @deprecated 旧字段，读时折叠进 executionGuidance；写入只写 executionGuidance。 */
  description?: string;
  /** @deprecated 旧字段，读时折叠进 executionGuidance；写入只写 executionGuidance。 */
  prompt?: string;
  /** @deprecated 旧字段，读时折叠进 executionGuidance；写入只写 executionGuidance。 */
  guidance?: string;
  status: TaskStatus;
  acceptance?: string;
  /** 任务声明的成果与写入范围；旧 Markdown 可能未声明写入范围。 */
  planDeliverable?: string;
  planWriteFiles?: string[];
  /** 任务中必须实际执行并返回零退出码的验收命令。 */
  verificationCommands?: string[];
  /** 尚待后验的工作区路径；执行中的空数组表示已追踪但未改动，缺省表示未知。 */
  planChangedPaths?: string[];
  /** 路径 → 首次计划写入前的内容指纹；null 表示当时不存在，未记录则无法确认撤销结果。 */
  planChangeBaselines?: Record<string, string | null>;
  /** 旧版已提交的任务结果（历史数据兼容）；result 仍保留兼容的可读报告。 */
  planTaskOutcome?: {
    submittedStatus: "completed" | "failed";
    result: string;
    verification?: string;
    existingFailures?: string;
    gateFailure?: string;
  };
  dependsOn: string[];
  /** 任务类型：implementation 产出变更，verification 验证正确性（由任务分解写入）。 */
  kind?: "implementation" | "verification";
  /** status 为 failed 时的失败类别；缺省视为 implementation（阻断后继）。 */
  failureKind?: TaskFailureKind;
  result?: string;
  retryCount: number;
  maxRetries: number;
  /** Verification criteria for this task (optional). */
  verificationCriteria?: {
    command: string;
    expectedOutput: string;
    exitCode?: number;
  };
  /** Rollback strategy if this task fails (optional). */
  rollbackStrategy?: string;
  /** Estimated complexity level (optional). */
  estimatedComplexity?: "low" | "medium" | "high";
  /** 当前子任务明确适用的用户约束（由任务分解写入）。 */
  userConstraints?: string[];
  /** 当前子任务在任务分解时的进度状态。 */
  progressStatus?: string;
  /**
   * 当前子任务可复用的全部相关历史（由任务分解写入的自由文本）。
   * React 循环应直接使用，避免对同一内容重复探索。
   */
  relevantHistory?: TaskRelevantHistory;
}

/** 会话任务执行快照元数据（Spec 任务工作流使用；沿用历史 .active.json 落盘形状）。 */
export interface ActivePlanMeta {
  path: string;
  approvedAt: string;
  documentDigest?: string;
  title?: string;
  tasks: TaskItem[];
  currentTaskId: string | null;
  /** 执行生命周期状态。缺省视为 "approved"（旧数据兼容）。 */
  status?: "pending_approval" | "approved" | "executing" | "completed";
  /** 归属的会话 ID。用于多会话场景下的任务隔离。 */
  sessionId?: string | null;
}

const PLANS_DIR = ".owncoder/plans";

/** 会话标识摘要作为稳定目录名，避免路径穿越和命名歧义。 */
export function sessionArtifactDir(kind: "plans" | "specs", sessionId: string): string {
  if (!sessionId?.trim()) throw new Error("文档缺少会话标识");
  return `.owncoder/${kind}/sessions/${createHash("sha256").update(sessionId).digest("hex")}`;
}

export function assertSessionArtifactPath(relPath: string, sessionId: string): void {
  if (!(["plans", "specs"] as const).some((kind) => relPath.startsWith(`${sessionArtifactDir(kind, sessionId)}/`))
    || relPath.includes("\\") || !relPath.endsWith(".md")
    || relPath.slice(".owncoder/".length).split("/").some((part) => !part || part.startsWith("."))) {
    throw new Error("文档不属于当前会话或路径无效");
  }
}

export const ACTIVE_DIR = ".owncoder/plans/.active";

export function plansDirAbs(workspaceRoot: string): string {
  return resolve(workspaceRoot, PLANS_DIR);
}

export async function ensurePlansDir(workspaceRoot: string): Promise<string> {
  const dir = plansDirAbs(workspaceRoot);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function readPlanFile(workspaceRoot: string, relPath: string, sessionId?: string): Promise<string> {
  if (!sessionId) throw new Error("读取文档缺少会话标识");
  assertSessionArtifactPath(relPath, sessionId);
  const abs = resolve(workspaceRoot, relPath);
  const real = await fs.realpath(abs);
  const sessionRoot = resolve(workspaceRoot, relPath.split("/").slice(0, 4).join("/"));
  if (await fs.realpath(sessionRoot) !== sessionRoot) throw new Error("会话目录不能是链接");
  const relativePath = relative(sessionRoot, real);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) throw new Error("文档链接越过会话目录");
  const owner = JSON.parse(await fs.readFile(`${abs}.owner.json`, "utf8"));
  if (owner.sessionId !== sessionId) throw new Error("文档所属会话不匹配");
  return fs.readFile(abs, "utf8");
}

export /** Get the path for session-scoped active plan meta file. */
function activeMetaPath(workspaceRoot: string, sessionId?: string): string {
  if (!sessionId) {
    throw new Error("活动计划缺少会话标识");
  }
  return resolve(workspaceRoot, ACTIVE_DIR, `${createHash("sha256").update(sessionId).digest("hex")}.json`);
}

async function ensureActiveDir(workspaceRoot: string): Promise<void> {
  await fs.mkdir(resolve(workspaceRoot, ACTIVE_DIR), { recursive: true });
}

/** 清单是否全部成功收尾：failed 虽放行依赖，但不算完成（收尾时仍需给出失败警告汇总）。 */
export function allPlanTasksCompleted(tasks: TaskItem[]): boolean {
  return Array.isArray(tasks) && tasks.length > 0
    && tasks.every((task) => !!task && (task.status === "completed" || task.status === "skipped"));
}

export async function readActiveMeta(workspaceRoot: string, sessionId?: string): Promise<ActivePlanMeta | null> {
  try {
    const path = activeMetaPath(workspaceRoot, sessionId);
    const raw = await fs.readFile(path, "utf8");
    const meta = JSON.parse(raw) as Partial<ActivePlanMeta>;
    if (!sessionId || meta.sessionId !== sessionId || !meta?.path) return null;
    await readPlanFile(workspaceRoot, meta.path, sessionId);
    return normalizeActiveMeta(meta);
  } catch {
    // 无归属的旧全局数据安全失败，不自动认领。
    return null;
  }
}

/** Backfill tasks/currentTaskId for older `.active.json` files. */
export function normalizeActiveMeta(meta: Partial<ActivePlanMeta>): ActivePlanMeta {
  const tasks = normalizeTasks(meta.tasks);
  const currentTaskId = typeof meta.currentTaskId === "string" && tasks.some((task) => task.id === meta.currentTaskId)
    ? meta.currentTaskId
    : null;
  return {
    path: meta.path ?? "",
    sessionId: meta.sessionId,
    approvedAt: meta.approvedAt ?? new Date().toISOString(),
    ...(typeof meta.documentDigest === "string" ? { documentDigest: meta.documentDigest } : {}),
    title: meta.title,
    tasks,
    currentTaskId,
    status: meta.status === "pending_approval" || meta.status === "approved" || meta.status === "executing" || meta.status === "completed"
      ? meta.status
      : "approved",
  };
}


/**
 * 把任务上的执行指引归一化为单一字符串。
 *
 * 读取时以 `executionGuidance` 为首选；缺失的旧字段按
 * description → prompt → guidance 顺序折叠追加（与首选去重），
 * 避免旧轮次里的「怎么做」在升级后丢失。
 */
function foldExecutionGuidance(t: {
  executionGuidance?: unknown;
  description?: unknown;
  prompt?: unknown;
  guidance?: unknown;
}): string {
  const pick = (value: unknown): string =>
    typeof value === "string" ? value.trim() : "";
  const primary = pick(t.executionGuidance);
  const parts = [primary];
  for (const legacy of [pick(t.description), pick(t.prompt), pick(t.guidance)]) {
    if (!legacy) continue;
    if (parts.some((part) => part.includes(legacy))) continue;
    parts.push(legacy);
  }
  return parts.filter(Boolean).join("\n");
}

function isPlanChangedPath(path: unknown): path is string {
  return typeof path === "string" && !/[:\\\0]/.test(path) && path.split("/").every((part) => part.trim() && part !== "." && part !== "..");
}

function normalizeTask(t: Partial<TaskItem>): Omit<TaskItem, "id"> & { id?: string } {
  // Parse verification criteria
  let verificationCriteria: TaskItem["verificationCriteria"] = undefined;
  if (t.verificationCriteria && typeof t.verificationCriteria === "object") {
    const vc = t.verificationCriteria as Record<string, unknown>;
    if (typeof vc.command === "string" && typeof vc.expectedOutput === "string") {
      verificationCriteria = {
        command: vc.command,
        expectedOutput: vc.expectedOutput,
        exitCode: typeof vc.exitCode === "number" ? vc.exitCode : 0,
      };
    }
  }
  
  // Parse rollback strategy
  const rollbackStrategy = typeof t.rollbackStrategy === "string" 
    ? t.rollbackStrategy.trim() || undefined 
    : undefined;
  
  // Parse estimated complexity
  const estimatedComplexity = t.estimatedComplexity === "low" || 
    t.estimatedComplexity === "medium" || 
    t.estimatedComplexity === "high"
    ? t.estimatedComplexity
    : undefined;

  const userConstraints = Array.isArray(t.userConstraints)
    ? t.userConstraints.filter((value): value is string => typeof value === "string")
      .map((value) => value.trim()).filter(Boolean)
    : [];
  const progressStatus = typeof t.progressStatus === "string" && t.progressStatus.trim()
    ? t.progressStatus.trim()
    : undefined;
  // 保留子任务可复用的相关历史（字符串；兼容旧 files 对象）
  const relevantHistory = normalizeRelevantHistory(t.relevantHistory);
  const outcome = t.planTaskOutcome;
  const planTaskOutcome = outcome && (t.status === "completed" || t.status === "failed")
    && (outcome.submittedStatus === "completed" || outcome.submittedStatus === "failed")
    && typeof outcome.result === "string" && outcome.result.trim()
    ? {
      submittedStatus: outcome.submittedStatus,
      result: outcome.result,
      ...(typeof outcome.verification === "string" ? { verification: outcome.verification } : {}),
      ...(typeof outcome.existingFailures === "string" ? { existingFailures: outcome.existingFailures } : {}),
      ...(typeof outcome.gateFailure === "string" ? { gateFailure: outcome.gateFailure } : {}),
    } : undefined;

  return {
    // 缺失 id 的条目不生成占位 id；normalizeTasks 会直接丢弃。
    ...(typeof t.id === "string" && t.id.trim() ? { id: t.id } : {}),
    ...(typeof t.sourceLine === "number" && Number.isSafeInteger(t.sourceLine) && t.sourceLine > 0 ? { sourceLine: t.sourceLine } : {}),
    executionGuidance: foldExecutionGuidance(t),
    status: t.status === "in_progress" || t.status === "partial" || t.status === "completed" || t.status === "failed" || t.status === "skipped"
      ? t.status
      : "pending",
    acceptance: typeof t.acceptance === "string" ? t.acceptance : undefined,
    ...(typeof t.planDeliverable === "string" && t.planDeliverable.trim() ? { planDeliverable: t.planDeliverable } : {}),
    ...(Array.isArray(t.planWriteFiles) && t.planWriteFiles.every(isPlanChangedPath) ? { planWriteFiles: [...new Set(t.planWriteFiles)] } : {}),
    ...(Array.isArray(t.verificationCommands) ? { verificationCommands: t.verificationCommands.filter((cmd) => typeof cmd === "string" && cmd.trim()) } : {}),
    ...(Array.isArray(t.planChangedPaths) && t.planChangedPaths.every(isPlanChangedPath)
      ? { planChangedPaths: [...new Set(t.planChangedPaths)] } : {}),
    ...(t.planChangeBaselines && typeof t.planChangeBaselines === "object" && Array.isArray(t.planChangedPaths)
      ? { planChangeBaselines: Object.fromEntries(Object.entries(t.planChangeBaselines).filter(([path, hash]) =>
        isPlanChangedPath(path) && t.planChangedPaths!.includes(path) && (hash === null || (typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))))) } : {}),
    dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.filter((d) => typeof d === "string") : [],
    ...(t.kind === "implementation" || t.kind === "verification" ? { kind: t.kind } : {}),
    ...(t.failureKind === "verification" || t.failureKind === "implementation" ? { failureKind: t.failureKind } : {}),
    result: typeof t.result === "string" ? t.result : undefined,
    ...(planTaskOutcome ? { planTaskOutcome } : {}),
    retryCount: typeof t.retryCount === "number" ? t.retryCount : 0,
    maxRetries: typeof t.maxRetries === "number" ? t.maxRetries : 2,
    verificationCriteria,
    rollbackStrategy,
    estimatedComplexity,
    userConstraints,
    progressStatus,
    relevantHistory,
  };
}

/**
 * Normalize untrusted plan/IPC task arrays. Entries without a usable id are
 * dropped instead of being assigned a generated id, and duplicate ids are
 * kept as-is (the single-entry path always uses the fixed id "task_1").
 */
export function normalizeTasks(value: unknown): TaskItem[] {
  if (!Array.isArray(value)) return [];
  const tasks: TaskItem[] = [];
  for (const raw of value) {
    const task = normalizeTask((raw ?? {}) as Partial<TaskItem>);
    if (task.id) tasks.push({ ...task, id: task.id });
  }
  return tasks;
}

/** 旧 Markdown 计划沿用「编号步骤」标题定位；Spec/复选框文档直接走结构化解析。 */
function parseLegacyPlanSteps(content: string): TaskItem[] {
  const headings = fromMarkdown(content).children.filter((node) => node.type === "heading");
  const steps = headings.find((heading) => {
    const label = heading.children.map((node) => node.type === "text" ? node.value : "").join("").trim();
    return /^(?:\d+[.、)]\s*|[（(]\d+[）)]\s*)?(?:编号步骤|步骤|steps)\s*[:：]?$/i.test(label);
  });
  if (!steps) return parseStructuredTasks(content, false);
  const end = headings.find((heading) => heading.position!.start.line > steps.position!.end.line
    && heading.depth <= steps.depth);
  return parseStructuredTasks(content.split(/\r?\n/)
    .slice(steps.position!.end.line, end ? end.position!.start.line - 1 : undefined).join("\n"), false);
}

/** 从 Kiro 风格 tasks.md / 旧 Markdown 计划中提取任务清单（Spec 与历史文档专用）。 */
export function parseTasksFromMarkdown(content: string, specDocument = false): TaskItem[] {
  const tasks = specDocument ? parseStructuredTasks(content, true) : parseLegacyPlanSteps(content);
  if (!specDocument && tasks.length === 0) {
    const compact = content.trim();
    if (compact) {
      tasks.push({
        id: "task_1",
        executionGuidance: compact,
        status: "pending",
        dependsOn: [],
        retryCount: 0,
        maxRetries: 2,
      });
    }
  }
  return tasks;
}

function parseStructuredTasks(content: string, specDocument: boolean): TaskItem[] {
  const lines = content.split(/\r?\n/);
  const tasks: TaskItem[] = [];
  const taskEntries: Array<{ index: number; title: string; marker: string }> = [];
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const checkbox = line.match(TASK_CHECKBOX_LINE);
    if (checkbox) {
      taskEntries.push({ index: i, title: checkbox[2]!.trim(), marker: checkbox[1]! });
      continue;
    }
    // 普通计划允许编号动作，Spec 文件仍只识别复选框。
    const ordered = specDocument ? null : line.match(/^\s*(?:\d+[.、)]\s+|[（(]\d+[）)]\s*)(.+)$/);
    if (ordered) taskEntries.push({ index: i, title: ordered[1]!.trim(), marker: " " });
  }

  const fieldPattern = /^\s*(?:[-*+]\s+|>\s*)?(依赖|depends?\s*on|前置|文件|模块|files?|modules?|实现(?:要求)?|implementation|验收|验证|acceptance|verification|需求|requirement)\s*[:：]\s*(.*)$/i;
  const cleanContinuation = (line: string): string => line.replace(/^\s*(?:[-*+]\s+|>\s*)/, "").trim();
  const fieldValue = (fields: Map<string, string[]>, names: string[]): string => {
    for (const name of names) {
      const value = fields.get(name)?.join(" ").trim();
      if (value) return value;
    }
    return "";
  };
  const normalizeDependency = (value: string, position: number): string[] => {
    if (!value || /^(?:无|none|nil|n\/a|-)$/.test(value.trim().toLowerCase())) return [];
    return [...value.matchAll(/(?:task[_ -]?)?(\d+)/gi)]
      .map((match) => `task_${match[1]}`)
      .filter((id, index, all) => all.indexOf(id) === index)
      .filter((id) => specDocument || Number(id.slice(5)) <= position);
  };

  for (let entryIndex = 0; entryIndex < taskEntries.length; entryIndex++) {
    const entry = taskEntries[entryIndex]!;
    const end = taskEntries[entryIndex + 1]?.index ?? lines.length;
    const fields = new Map<string, string[]>();
    const extraLines: string[] = [];
    let currentField = "";
    for (const line of lines.slice(entry.index + 1, end)) {
      if (/^\s*#{1,6}\s/.test(line)) break;
      const match = line.match(fieldPattern);
      if (match) {
        const label = match[1]!.toLowerCase().replace(/\s+/g, " ");
        currentField = label;
        const values = fields.get(label) ?? [];
        if (match[2]!.trim()) values.push(match[2]!.trim());
        fields.set(label, values);
      } else if (currentField && line.trim()) {
        fields.get(currentField)?.push(cleanContinuation(line));
      } else if (line.trim()) {
        extraLines.push(cleanContinuation(line));
      }
    }

    const files = fieldValue(fields, ["文件", "模块", "file", "files", "module", "modules"]);
    const implementation = fieldValue(fields, ["实现", "实现要求", "implementation"]);
    const requirements = fieldValue(fields, ["需求", "requirement"]);
    const acceptance = fieldValue(fields, ["验收", "验证", "acceptance", "verification"]);
    const dependencies = fieldValue(fields, ["依赖", "depends on", "前置"]);
    const guidance = [
      entry.title.replace(/\s*[—–-]\s*$/, ""),
      ...extraLines,
      files ? `文件/模块: ${files}` : "",
      implementation ? `实现: ${implementation}` : "",
      requirements ? `需求: ${requirements}` : "",
    ].filter(Boolean).join("\n").trim();
    if (!guidance) continue;
    const id = `task_${tasks.length + 1}`;
    const hasDependencyField = ["依赖", "depends on", "前置"].some((name) => fields.has(name));
    const explicitDeps = normalizeDependency(dependencies, tasks.length);
    tasks.push({
      id,
      ...(specDocument ? { sourceLine: entry.index + 1 } : {}),
      executionGuidance: guidance,
      status: taskStatusFromCheckbox(entry.marker),
      acceptance: acceptance || undefined,
      dependsOn: hasDependencyField ? explicitDeps : tasks.length > 0 ? [`task_${tasks.length}`] : [],
      retryCount: 0,
      maxRetries: 2,
    });
  }

  return tasks;
}

export async function writeActiveMeta(
  workspaceRoot: string,
  meta: ActivePlanMeta,
  sessionId?: string,
): Promise<void> {
  if (!sessionId || meta.sessionId !== sessionId) throw new Error("活动计划所属会话不匹配");
  await readPlanFile(workspaceRoot, meta.path, sessionId);
  await ensurePlansDir(workspaceRoot);
  if (sessionId) {
    await ensureActiveDir(workspaceRoot);
  }
  const target = activeMetaPath(workspaceRoot, sessionId);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(meta, null, 2) + "\n", "utf8");
    // Same-directory rename gives readers either the previous complete state or
    // the complete new state, never a partially written active task graph.
    await fs.rename(temp, target);
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
}
export function extractTitle(content: string, fallback: string): string {
  try {
    const tree = fromMarkdown(content);
    for (const node of tree.children) {
      if (node.type === "heading" && node.depth === 1 && "children" in node && node.children?.length) {
        let text = "";
        for (const child of node.children) {
          if ("value" in child && typeof child.value === "string") {
            text += child.value;
          }
        }
        text = text.trim();
        if (text) return text.slice(0, 80);
      }
    }
  } catch {
    // fallback to regex if AST parsing fails
    const m = content.match(/^#\s+(.+)$/m);
    if (m) return m[1]!.trim().slice(0, 80);
  }
  return fallback.replace(/\.md$/, "").trim().slice(0, 80);
}

/** Pick the next task whose dependencies are all terminal (completed/skipped/failed — failures don't block). */
export function selectNextPendingTask(tasks: TaskItem[]): TaskItem | null {
  for (const t of tasks) {
    if (t.status !== "pending") continue;
    const ready = t.dependsOn.every((dep) => {
      const d = tasks.find((x) => x.id === dep);
      return d ? isDependencySatisfied(d) : false;
    });
    if (ready) return t;
  }
  return null;
}


/** Completed vs total counts for progress UI. */
export function taskProgress(tasks: TaskItem[]): { done: number; total: number } {
  const total = tasks.length;
  const done = tasks.filter((t) => t.status === "completed" || t.status === "skipped").length;
  return { done, total };
}

// ── 动态任务清单（add_tasks 工具的纯函数核心） ─────────────────────────────
// 任务分解产出的是初始清单；执行中模型可以增删改，把它当作"活清单"：
// 探索发现分解有误或遗漏时，模型直接改清单而不是重新分解一整轮。
// 两处消费方共享本函数：顺序 ReAct 路径（react.ts 闭包改
// ctx.tasks）与任务图路径（调度器闭包改共享数组，新任务经 readyTasks 自然
// 进入派发）。原地修改 + 浅拷贝草稿：任何校验失败整体不应用（原子性），
// 成功时保持数组引用不变（react-text-branch / 调度器持有同一份引用）。

export interface TaskListAddOp {
  /** 显式 id 可选；省略时自动分配 t{n}（不与现有 id 冲突）。 */
  id?: string;
  title?: string;
  /** 执行指引：指导下属如何完成该任务。 */
  executionGuidance?: string;
  /** @deprecated 旧字段，读时折叠进 executionGuidance。 */
  description?: string;
  /** @deprecated 旧字段，读时折叠进 executionGuidance。 */
  prompt?: string;
  /** @deprecated 旧字段，读时折叠进 executionGuidance。 */
  guidance?: string;
  kind?: "implementation" | "verification";
  dependsOn?: string[];
}

export interface TaskListOps {
  add?: TaskListAddOp[];
}

export type TaskListApplyOutcome =
  | { ok: true; summary: string }
  | { ok: false; error: string };

/** 依赖成环检测（含自环）：DFS 三色标记，返回环路径（首尾重复）或 null。 */
function findDependencyCycle(tasks: TaskItem[]): string[] | null {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    if (visited.has(id)) return null;
    if (visiting.has(id)) return stack.slice(stack.indexOf(id)).concat(id);
    const task = byId.get(id);
    if (!task) return null;
    visiting.add(id);
    stack.push(id);
    for (const dep of task.dependsOn) {
      const found = visit(dep);
      if (found) return found;
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
    return null;
  };
  for (const task of tasks) {
    const found = visit(task.id);
    if (found) return found;
  }
  return null;
}

/** 自动 id：取 t{n} 中 n 的最大值 +1；byId 随同批 add 实时增长，连续分配不冲突。 */
function nextAutoTaskId(byId: Map<string, TaskItem>): string {
  let max = 0;
  for (const id of byId.keys()) {
    const m = /^t(\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  let n = max + 1;
  while (byId.has(`t${n}`)) n++;
  return `t${n}`;
}

/** 渲染当前清单（add_tasks 的工具结果带这份，让模型看到变更生效）。 */
export function formatTaskList(tasks: TaskItem[]): string {
  const shown = tasks.slice(0, 40);
  const lines = shown.map((t) =>
    `- [${t.status}] ${t.id}: ${t.executionGuidance}${t.dependsOn.length ? ` (dependsOn: ${t.dependsOn.join(", ")})` : ""}`,
  );
  if (tasks.length > shown.length) lines.push(`… 共 ${tasks.length} 个任务，仅显示前 ${shown.length} 个`);
  return lines.join("\n");
}

function addTaskListItems(
  draft: TaskItem[],
  byId: Map<string, TaskItem>,
  adds: TaskListAddOp[],
  depCheckList: Array<{ owner: string; dependsOn: string[] }>,
  addedIds: string[],
): TaskListApplyOutcome | null {
  for (const op of adds) {
    // 归一化入口：新旧字段在这里折叠成 executionGuidance，下游只见新字段。
    const executionGuidance = foldExecutionGuidance(op);
    if (!executionGuidance) {
      return { ok: false, error: `add 任务失败：executionGuidance 必填（${op.id ? `id ${op.id}` : "无 id"}）。` };
    }
    const id = op.id?.trim() || nextAutoTaskId(byId);
    if (byId.has(id)) {
      return { ok: false, error: `add 任务失败：id "${id}" 已存在，换一个 id 或省略 id 自动分配。` };
    }
    const task: TaskItem = {
      id,
      executionGuidance,
      status: "pending",
      dependsOn: op.dependsOn ? [...op.dependsOn] : [],
      retryCount: 0,
      maxRetries: 2,
      ...(op.title?.trim() ? { progressStatus: op.title.trim() } : {}),
      ...(op.kind ? { kind: op.kind } : {}),
    };
    draft.push(task);
    byId.set(id, task);
    addedIds.push(id);
    if (op.dependsOn?.length) depCheckList.push({ owner: id, dependsOn: op.dependsOn });
  }
  return null;
}

/**
 * 把一批新增应用到任务清单（原地，append-only）。
 *
 * 校验（任一失败整体不应用）：
 * - add：id 不得与现有或同批新增冲突；executionGuidance 必填
 * - dependsOn：必须指向最终 id 集合（现有 + 同批新增），禁止自环
 * - 最终依赖图禁止成环
 *
 * 执行期计划只能追加新任务（对应 Codex 的 followup_task），不允许修改
 * 或删除既有任务——既有任务的终态由顺序任务驱动器判定。
 */
export function applyTaskListOps(tasks: TaskItem[], ops: TaskListOps): TaskListApplyOutcome {
  const adds = ops.add ?? [];
  if (adds.length === 0) {
    return { ok: false, error: "add_tasks 参数错误：add 必须提供非空数组。" };
  }

  // 草稿：浅拷贝，原子提交前不触碰真实数组。
  const draft: TaskItem[] = tasks.map((t) => ({ ...t, dependsOn: [...t.dependsOn] }));
  const byId = new Map(draft.map((t) => [t.id, t]));

  // 依赖校验清单（add 与 update 的 dependsOn 统一在全部落地后校验——
  // 这样 add 的依赖可以引用同批后出现的 add id）。
  const depCheckList: Array<{ owner: string; dependsOn: string[] }> = [];
  const addedIds: string[] = [];

  // 新增与更新分别执行，新增先落地以允许同批任务互相依赖。
  const addOutcome = addTaskListItems(draft, byId, adds, depCheckList, addedIds);
  if (addOutcome) return addOutcome;

  // ── 3. 依赖校验（统一在 add/update 落地后：同批 id 可见，禁止自环与悬空） ──
  for (const { owner, dependsOn } of depCheckList) {
    for (const dep of dependsOn) {
      if (dep === owner) {
        return { ok: false, error: `依赖校验失败：任务 "${owner}" 的 dependsOn 包含自身。` };
      }
      if (!byId.has(dep)) {
        return { ok: false, error: `依赖校验失败：任务 "${owner}" 的 dependsOn 引用了不存在的 id "${dep}"（可以是本批 add 的 id）。` };
      }
    }
  }

  // ── 4. 成环校验（作用于最终图） ──
  const cycle = findDependencyCycle(draft);
  if (cycle) {
    return { ok: false, error: `依赖成环，拒绝应用：${cycle.join(" → ")}。` };
  }

  // ── 5. 原子提交：保持原数组引用（调用方持有同一份引用） ──
  tasks.length = 0;
  tasks.push(...draft);

  return {
    ok: true,
    summary: `added ${addedIds.join(", ")}.\nCurrent task list:\n${formatTaskList(draft)}`,
  };
}
