/**
 * Spec-Driven Development — requirements → design → tasks (Kiro 风格).
 *
 * Three-layer document chain: public requirements/design under `docs/<feature>-requirement.md` and `docs/<feature>-design.md`,
 * private executable tasks under `.owncoder/specs/sessions/<session>/<feature>`:
 *   - requirement.md   — requirements document (WHAT to build: goals, scope, user
 *                 stories, optional R/FR identifiers, acceptance criteria,
 *                 constraints — no technical design content)
 *   - design.md — HOW to build (architecture, components, interfaces, data
 *                 models, flows, error handling, testing strategy, optional
 *                 requirements traceability)
 *   - tasks.md  — execution checklist (Kiro-style checkbox tasks, each with
 *                 dependencies, files/modules, implementation requirements,
 *                 verification and requirement references; parsed by plans.ts,
 *                 executed by the existing plan executor after approval)
 *
 * Lifecycle: empty → spec( awaiting approval ) → design( awaiting approval )
 *            → tasks( awaiting approval ) → approved (executed via plans.ts).
 *
 * 评审状态保存在当前会话的 `<feature>/.state.json` 中。保存不校验正文；
 * 启动任务执行时仍会校验任务清单。
 */

import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve, relative, isAbsolute } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { parseTasksFromMarkdown, readPlanFile, sessionArtifactDir, type TaskItem } from "./plans.ts";


const STATE_FILE = ".state.json";
const PUBLIC_DOCS_DIR = "docs";
const PUBLIC_OWNER_DIR = "public-docs";
const PUBLIC_OWNER_FILE = ".owner.json";

export type SpecPhase = "spec" | "design" | "tasks";

/** Phase name → on-disk document filename (the spec phase lives in requirement.md). */
export function phaseFileName(phase: string): string {
  return phase === "spec" ? "requirement.md" : `${phase}.md`;
}

/** Gate state of the spec → design → tasks chain. */
export type SpecStage =
  | "awaiting_spec_approval"
  | "spec_approved"
  // Persisted names retained for existing sessions: design is read, not formally approved.
  | "awaiting_design_approval"
  | "design_approved"
  | "awaiting_tasks_approval"
  | "approved";

export interface SpecWorkflowState {
  sessionId: string;
  feature: string;
  stage: SpecStage;
  updatedAt: string;
}

export interface SpecFeature {
  name: string;
  title: string;
  phases: SpecPhase[];
  complete: boolean;
  mtimeMs: number;
  stage: SpecStage | null;
}

export interface SpecStatus {
  feature: string;
  hasSpec: boolean;
  hasDesign: boolean;
  hasTasks: boolean;
  tasks: TaskItem[];
  /** How far along the spec → design → tasks chain the documents go. */
  phase: "empty" | "spec" | "design" | "tasks" | "ready";
  /** Current approval gate, read from the feature's .state.json. */
  stage: SpecStage | null;
}

export function featureDirRel(feature: string, sessionId: string): string {
  return `${sessionArtifactDir("specs", sessionId)}/${slugify(feature)}`;
}

function featureDirAbs(workspaceRoot: string, feature: string, sessionId: string): string {
  return resolve(workspaceRoot, featureDirRel(feature, sessionId));
}

function publicPhaseFileName(feature: string, phase: SpecPhase): string {
  const slug = assertFeatureName(feature);
  if (phase !== "spec" && phase !== "design") throw new Error("公共文档只支持 requirement/design 阶段");
  return `${slug}-${phaseFileName(phase)}`;
}

function publicPhasePath(workspaceRoot: string, feature: string, phase: SpecPhase): string {
  return join(resolve(workspaceRoot, PUBLIC_DOCS_DIR), publicPhaseFileName(feature, phase));
}

export function publicPhaseRel(feature: string, phase: SpecPhase): string {
  return `${PUBLIC_DOCS_DIR}/${publicPhaseFileName(feature, phase)}`;
}

function publicOwnerPath(workspaceRoot: string, feature: string, _sessionId: string): string {
  return resolve(workspaceRoot, ".owncoder", "specs", PUBLIC_OWNER_DIR, `${slugify(feature)}${PUBLIC_OWNER_FILE}`);
}

async function assertPublicDocsRoot(workspaceRoot: string): Promise<string> {
  const docs = resolve(workspaceRoot, PUBLIC_DOCS_DIR);
  await fs.mkdir(docs, { recursive: true });
  const realDocs = await fs.realpath(docs);
  if (realDocs !== docs) throw new Error("docs 目录不能是符号链接");
  return realDocs;
}

async function assertPublicFeaturePath(workspaceRoot: string, feature: string, phase: SpecPhase): Promise<string> {
  const docs = await assertPublicDocsRoot(workspaceRoot);
  const target = publicPhasePath(workspaceRoot, feature, phase);
  const rel = relative(docs, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("公共文档路径越界");
  const stat = await fs.lstat(target).catch(() => null);
  if (stat?.isSymbolicLink()) throw new Error("公共文档不能是符号链接");
  return target;
}

async function claimPublicDocs(workspaceRoot: string, feature: string, phase: SpecPhase, sessionId: string): Promise<void> {
  const target = await assertPublicFeaturePath(workspaceRoot, feature, phase);
  const ownerPath = publicOwnerPath(workspaceRoot, feature, sessionId);
  const ownerDir = resolve(ownerPath, "..");
  await fs.mkdir(ownerDir, { recursive: true });
  const ownerDirStat = await fs.lstat(ownerDir);
  if (ownerDirStat.isSymbolicLink()) throw new Error("公共文档 owner 目录不能是符号链接");
  let owner: { sessionId?: string } | null = null;
  try { owner = JSON.parse(await fs.readFile(ownerPath, "utf8")) as { sessionId?: string }; } catch { /* first claim */ }
  if (owner?.sessionId && owner.sessionId !== sessionId) {
    throw new Error(`docs/${slugify(feature)} 已属于另一个会话，拒绝覆盖公共文档`);
  }
  if (!owner?.sessionId) {
    await fs.writeFile(ownerPath, JSON.stringify({ sessionId }, null, 2), "utf8");
  }
  void target;
}

async function assertPublicOwner(workspaceRoot: string, feature: string, phase: SpecPhase, sessionId: string): Promise<void> {
  await assertPublicFeaturePath(workspaceRoot, feature, phase);
  try {
    const owner = JSON.parse(await fs.readFile(publicOwnerPath(workspaceRoot, feature, sessionId), "utf8")) as { sessionId?: string };
    if (owner.sessionId !== sessionId) throw new Error("公共文档所属会话不匹配");
  } catch (error) {
    if (error instanceof Error && error.message === "公共文档所属会话不匹配") throw error;
    throw new Error(`docs/${slugify(feature)} 尚未绑定当前会话`);
  }
}

async function readPublicPhase(workspaceRoot: string, feature: string, phase: SpecPhase, sessionId: string): Promise<string> {
  await assertPublicOwner(workspaceRoot, feature, phase, sessionId);
  const path = publicPhasePath(workspaceRoot, feature, phase);
  const stat = await fs.lstat(path).catch(() => null);
  if (stat?.isSymbolicLink()) throw new Error("公共文档不能是符号链接");
  return fs.readFile(path, "utf8");
}

async function savePublicPhase(workspaceRoot: string, feature: string, phase: SpecPhase, content: string, sessionId: string): Promise<string> {
  await claimPublicDocs(workspaceRoot, feature, phase, sessionId);
  const target = await assertPublicFeaturePath(workspaceRoot, feature, phase);
  const file = publicPhaseFileName(feature, phase);
  const body = content.trim().startsWith("#") ? content : `# ${file.replace(".md", "")}: ${slugify(feature)}\n\n${content}`;
  const existing = await fs.lstat(target).catch(() => null);
  if (existing?.isSymbolicLink()) throw new Error("公共文档不能是符号链接");
  const tmp = `${target}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, body.endsWith("\n") ? body : `${body}\n`, "utf8");
  await fs.rename(tmp, target);
  return publicPhaseRel(feature, phase);
}

function assertFeatureName(feature: string): string {
  const slug = slugify(feature);
  if (!slug) throw new Error("invalid feature name");
  if (slug.startsWith(".")) throw new Error("invalid feature name");
  return slug;
}

/**
 * 把一个特性解析到磁盘上唯一的一个目录。
 *
 * 同一特性在不同阶段可能被写成不同的名字（"登录流程" 之后再给英文 slug
 * "login-flow"，或 "login-flow" 与 "loginflow"）。slugify 已经吃掉大部分
 * 差异，但只差分隔符的写法仍会各建一个目录——那正是同一项目出现两份 spec
 * 的来源。因此当已存在目录与请求名在去掉分隔符后一致时，复用已存在目录。
 */
async function resolveFeatureSlug(workspaceRoot: string, feature: string, sessionId: string): Promise<string> {
  const slug = assertFeatureName(feature);
  let entries;
  try {
    entries = await fs.readdir(resolve(workspaceRoot, sessionArtifactDir("specs", sessionId)), { withFileTypes: true });
  } catch {
    return slug;
  }
  const names = entries
    .filter((ent) => ent.isDirectory() && !ent.name.startsWith(".") && ent.name.replace(/-/g, "") === slug.replace(/-/g, ""))
    .map((ent) => ent.name);
  if (names.length === 0) return slug;
  const candidates = await Promise.all(names.map(async (name) => {
    let mtimeMs = 0;
    for (const file of ["requirement.md", "design.md", "tasks.md", STATE_FILE]) {
      try {
        mtimeMs = Math.max(mtimeMs, (await fs.stat(join(resolve(workspaceRoot, sessionArtifactDir("specs", sessionId)), name, file))).mtimeMs);
      } catch {
        // Ignore missing legacy phase files.
      }
    }
    return { name, mtimeMs };
  }));
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))[0]!.name;

}

// ── Content contracts ──────────────────────────────────────
//
// 任务清单校验仅在启动执行时使用，不参与保存。

/** Requirement ids (R1 / FR1, …) referenced by design/tasks documents. */
const REQ_ID = /\b(FR|R)(\d+)\b/gi;

function extractReqIds(content: string): string[] {
  return [...content.matchAll(REQ_ID)].map((m) => `${m[1]!.toUpperCase()}${m[2]}`);
}

function uniqueSorted(ids: string[]): string[] {
  return [...new Set(ids)].sort((a, b) => {
    const ai = Number(a.replace(/^[A-Z]+/i, ""));
    const bi = Number(b.replace(/^[A-Z]+/i, ""));
    return ai - bi || a.localeCompare(b);
  });
}


/** Checkbox task line: `- [ ] …` / `1. [ ] …` (Kiro-style), plus progress markers `[x]` done, `[-]` failed, `[/]` running. */
const TASK_LINE = /^\s*(?:[-*]|\d+[.、)])\s+\[[ xX\-\/]\]\s+(.+)$/;

/** Field labels a Kiro-style task must carry (依赖 / 文件 / 实现 / 验收 / 需求). */
const TASK_FIELD_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /(依赖|depends? on|前置)\s*[:：]/i, label: "dependencies" },
  { re: /(文件|模块|files?|modules?)\s*[:：]/i, label: "files/modules" },
  { re: /(实现(要求)?|implementation)\s*[:：]/i, label: "implementation requirements" },
  { re: /(验收|验证|acceptance|verification)\s*[:：]/i, label: "verification" },
  { re: /(需求|requirement)\s*[:：]/i, label: "requirement references" },
];

/**
 * Validate the phase-3 task list (tasks.md).
 *
 * Kiro-style checkbox tasks; each task must carry dependencies, files/modules,
 * implementation requirements, verification and requirement references.
 * Called with the design content so unknown references and missing
 * coverage are caught. Rejects empty documents and lists without checkboxes.
 */
export function validateTasksContent(content: string, designContent?: string): void {
  const text = content.trim();
  if (!text) throw new Error("tasks.md must not be empty");

  const lines = text.split(/\r?\n/);
  const taskEntries = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => TASK_LINE.test(line));
  if (taskEntries.length === 0) {
    throw new Error(
      "tasks.md must contain checkbox tasks (\"- [ ] …\" or \"1. [ ] …\") — plain paragraphs or numbered lists without checkboxes are not executable",
    );
  }

  const ids = extractReqIds(text);

  if (designContent !== undefined) {
    const designIds = uniqueSorted(extractReqIds(designContent));
    if (designIds.length > 0) {
      const taskIds = new Set(ids);
      const unknown = uniqueSorted(ids).filter((id) => !designIds.includes(id));
      if (unknown.length > 0) {
        throw new Error(
          `tasks.md references unknown requirement ids: ${unknown.join(", ")} — only ids traced in the design.md (${designIds.join(", ")}) are valid`,
        );
      }
      const missing = designIds.filter((id) => !taskIds.has(id));
      if (missing.length > 0) {
        throw new Error(
          `tasks.md does not cover requirements: ${missing.join(", ")} — every requirement traced in the design must be covered by at least one task`,
        );
      }
    }
  }

  taskEntries.forEach(({ line, index }, i) => {
    const body = line.match(TASK_LINE)![1]!;
    const block = [body, ...collectTaskBlock(lines, index)];
    const missing = TASK_FIELD_PATTERNS.filter(({ re }) => !block.some((l) => re.test(l))).map(({ label }) => label);
    if (missing.length > 0) {
      throw new Error(
        `tasks.md task #${i + 1} ("${body.slice(0, 60)}${body.length > 60 ? "…" : ""}") is missing required fields: ${missing.join(", ")}. ` +
          "Each Kiro-style task must state its dependencies (依赖:), files/modules (文件:), implementation requirements (实现:), verification (验收:) and requirement references (需求: R…).",
      );
    }
  });
}

/** Lines belonging to one checkbox task: following sub-lines until the next task/heading. */
function collectTaskBlock(lines: string[], taskLineIndex: number): string[] {
  const block: string[] = [];
  for (let i = taskLineIndex + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (TASK_LINE.test(l) || /^#{1,6}\s/.test(l)) break;
    block.push(l);
  }
  return block;
}

// ── Save / read each phase ─────────────────────────────────

export async function saveSpec(
  workspaceRoot: string,
  feature: string,
  content: string,
  sessionId: string,
): Promise<string> {

  return savePublicPhase(workspaceRoot, feature, "spec", content, sessionId);
}

export async function saveDesign(
  workspaceRoot: string,
  feature: string,
  content: string,
  sessionId: string,
): Promise<string> {

  return savePublicPhase(workspaceRoot, feature, "design", content, sessionId);
}

export async function saveTasks(
  workspaceRoot: string,
  feature: string,
  content: string,
  sessionId: string,
): Promise<string> {

  return savePhase(workspaceRoot, feature, "tasks.md", content, sessionId);
}

async function savePhase(
  workspaceRoot: string,
  feature: string,
  file: string,
  content: string,
  sessionId: string,
): Promise<string> {
  const slug = await resolveFeatureSlug(workspaceRoot, feature, sessionId);
  const dir = featureDirAbs(workspaceRoot, slug, sessionId);
  await fs.mkdir(dir, { recursive: true });
  const body = content.trim().startsWith("#")
    ? content
    : `# ${file.replace(".md", "")}: ${slug}\n\n${content}`;
  await fs.writeFile(join(dir, file), body.endsWith("\n") ? body : `${body}\n`, "utf8");
  await fs.writeFile(`${join(dir, file)}.owner.json`, JSON.stringify({ sessionId }), "utf8");
  return `${featureDirRel(slug, sessionId)}/${file}`;
}

export async function readSpecPhase(
  workspaceRoot: string,
  feature: string,
  phase: SpecPhase,
  sessionId: string,
): Promise<string> {
  const slug = await resolveFeatureSlug(workspaceRoot, feature, sessionId);
  try {
    if (phase === "spec" || phase === "design") {
      return await readPublicPhase(workspaceRoot, slug, phase, sessionId);
    }
    return await readPlanFile(workspaceRoot, `${featureDirRel(slug, sessionId)}/${phaseFileName(phase)}`, sessionId);
  } catch {
    throw new Error(`${phaseFileName(phase)} not found for feature ${slug}`);
  }
}

// ── Approval gate state ────────────────────────────────────

export function stageForPhase(phase: SpecPhase): SpecStage {
  switch (phase) {
    case "spec": return "awaiting_spec_approval";
    case "design": return "awaiting_design_approval";
    case "tasks": return "awaiting_tasks_approval";
  }
}

/** The phase this stage is waiting on (null when between phases or approved). */
export function phaseUnderReview(stage: SpecStage | null): SpecPhase | null {
  switch (stage) {
    case "awaiting_spec_approval": return "spec";
    case "awaiting_design_approval": return "design";
    case "awaiting_tasks_approval": return "tasks";
    default: return null;
  }
}

export async function readFeatureState(
  workspaceRoot: string,
  feature: string,
  sessionId: string,
): Promise<SpecWorkflowState | null> {
  const slug = await resolveFeatureSlug(workspaceRoot, feature, sessionId);
  try {
    const raw = await fs.readFile(join(featureDirAbs(workspaceRoot, slug, sessionId), STATE_FILE), "utf8");
    const parsed = JSON.parse(raw) as Partial<SpecWorkflowState>;
    if (!parsed || parsed.sessionId !== sessionId || parsed.feature !== slug || typeof parsed.stage !== "string") return null;
    return { sessionId, feature: slug, stage: parsed.stage as SpecStage, updatedAt: parsed.updatedAt ?? "" };
  } catch {
    return null;
  }
}

export async function writeFeatureState(
  workspaceRoot: string,
  feature: string,
  stage: SpecStage,
  sessionId: string,
): Promise<void> {
  const slug = await resolveFeatureSlug(workspaceRoot, feature, sessionId);
  const dir = featureDirAbs(workspaceRoot, slug, sessionId);
  await fs.mkdir(dir, { recursive: true });
  const state: SpecWorkflowState = {
    sessionId,
    feature: slug,
    stage,
    updatedAt: new Date().toISOString(),
  };
  const tmp = join(dir, `${STATE_FILE}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await fs.rename(tmp, join(dir, STATE_FILE));
}

// ── List / status ──────────────────────────────────────────

export async function listSpecs(workspaceRoot: string, sessionId: string): Promise<SpecFeature[]> {
  const dir = resolve(workspaceRoot, sessionArtifactDir("specs", sessionId));
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: SpecFeature[] = [];


  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    if (!await readFeatureState(workspaceRoot, ent.name, sessionId)) continue;
    const fdir = join(dir, ent.name);
    const phases: SpecPhase[] = [];
    let mtimeMs = 0;
    let title = ent.name;
    for (const p of ["spec", "design", "tasks"] as SpecPhase[]) {
      const pFile = p === "tasks" ? join(fdir, phaseFileName(p)) : publicPhasePath(workspaceRoot, ent.name, p);
      if (await readSpecPhase(workspaceRoot, ent.name, p, sessionId).then(() => true, () => false)) {
        phases.push(p);
        const st = await fs.stat(pFile);
        if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
        if (p === "spec") {
          const text = await fs.readFile(pFile, "utf8").catch(() => "");
          let heading = "";
          try {
            const tree = fromMarkdown(text);
            for (const node of tree.children) {
              if (node.type === "heading" && node.depth === 1 && "children" in node && node.children?.length) {
                for (const child of node.children) {
                  if ("value" in child && typeof child.value === "string") heading += child.value;
                }
                break;
              }
            }
          } catch {
            // fallback to regex if AST parsing fails
            const m = text.match(/^#\s+(.+)$/m);
            if (m) heading = m[1]!;
          }
          if (heading) title = heading.replace(/^(Spec|Requirement):\s*/i, "").trim();
        }
      }
    }
    const state = await readFeatureState(workspaceRoot, ent.name, sessionId);
    out.push({
      name: ent.name,
      title,
      phases,
      complete: phases.length === 3,
      mtimeMs,
      stage: state?.stage ?? null,
    });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export async function getSpecStatus(
  workspaceRoot: string,
  feature: string,
  sessionId: string,
): Promise<SpecStatus> {
  const slug = await resolveFeatureSlug(workspaceRoot, feature, sessionId);
  const dir = featureDirAbs(workspaceRoot, slug, sessionId);
  const exists = (phase: SpecPhase) => readSpecPhase(workspaceRoot, slug, phase, sessionId).then(() => true, () => false);
  const hasSpec = await exists("spec");
  const hasDesign = await exists("design");
  const hasTasks = await exists("tasks");
  let tasks: TaskItem[] = [];
  if (hasTasks) {
    try {
      tasks = parseTasksFromMarkdown(await fs.readFile(join(dir, "tasks.md"), "utf8"));
    } catch {
      /* */
    }
  }
  const phase: SpecStatus["phase"] = !hasSpec
    ? "empty"
    : !hasDesign
      ? "spec"
      : !hasTasks
        ? "design"
        : "ready";
  const state = await readFeatureState(workspaceRoot, slug, sessionId);
  return {
    feature: slug,
    hasSpec,
    hasDesign,
    hasTasks,
    tasks,
    phase,
    stage: state?.stage ?? null,
  };
}

/** Keep legacy stage keys out of user-facing design status. */
export function specStageDisplay(stage: SpecStage | null): string {
  switch (stage) {
    case "awaiting_spec_approval":
    case "spec_approved": return "待查看需求，可直接表达继续生成设计或修改需求的意图";
    case "awaiting_design_approval":
    case "design_approved": return "待查看设计，可直接表达继续生成任务或修改设计的意图";
    case "awaiting_tasks_approval": return "任务清单已生成，可在预览中执行单项或全部任务";
    case "approved": return "任务清单已激活";
    default: return "unknown";
  }
}

/** Compact status summary for tool output. */
export function formatSpecStatus(status: SpecStatus): string {
  const parts: string[] = [
    `## Spec: ${status.feature}`,
    `stage: ${specStageDisplay(status.stage)}`,
    `- spec: ${status.hasSpec ? "✅" : "⬜"}`,
    `- design: ${status.hasDesign ? "✅" : "⬜"}`,
    `- tasks: ${status.hasTasks ? "✅" : "⬜"}`,
  ];
  if (status.tasks.length > 0) {
    const done = status.tasks.filter((t) => t.status === "completed" || t.status === "skipped").length;
    const partial = status.tasks.filter((t) => t.status === "partial").length;
    parts.push(`- task progress: ${done}/${status.tasks.length}${partial > 0 ? ` (partial: ${partial})` : ""}`);
  }
  return parts.join("\n");
}

// ── helpers ────────────────────────────────────────────────

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gi, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}
