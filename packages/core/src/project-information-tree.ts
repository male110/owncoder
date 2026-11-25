import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isSkipDirName } from "./harness/tools/fs-shared.ts";
import { PENDING_CONFLICT_PREFIX, type ProjectInformationSnapshot } from "./project-information.ts";

/**
 * 工作区总档第 3 章的确定性探测：目录树、包职责与依赖方向全部来自 readdir 与 package.json，
 * 不由模型提供，也不写死任何具体仓库的路径。输出仍是单行条目文本，由调用方加 `- ` 前缀。
 */

/** 目录树的体积边界：正文行数上限与每层展开配额；maxLines <= 0 时只列根目录一层。 */
export const PROJECT_INFORMATION_TREE_LIMITS = Object.freeze({
  maxLines: 44,
  rootEntries: 16,
  groupEntries: 12,
  packageEntries: 8,
  /** 包内 src/ 再展开一层的「仅目录」子项配额。 */
  srcSubdirectories: 10,
  noteChars: 60,
});

/** 注入预算不足时依次尝试的树行数上限；全部失败后由调用方放弃目录树。 */
export const TREE_LINE_LADDER = Object.freeze([44, 28, 16, 0]);

/** 常见构建产物目录：在通用扫描名单之外额外忽略，避免目录树被打包输出占满。 */
export const TREE_EXTRA_SKIP_DIRS = Object.freeze(new Set(["release", "releases"]));

/** 常见构建产物文件后缀：增量编译信息与日志不进入目录树。 */
export const TREE_SKIP_FILE_SUFFIXES = Object.freeze([".tsbuildinfo", ".log"]);

function skipTreeEntry(name: string, isDirectory: boolean): boolean {
  if (isSkipDirName(name)) return true;
  const lower = name.toLowerCase();
  return isDirectory ? TREE_EXTRA_SKIP_DIRS.has(lower) : TREE_SKIP_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

const limits = PROJECT_INFORMATION_TREE_LIMITS;
const unsafeNote = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|-----BEGIN /u;
/** 占位文案不得进入正文：注释必须是已核实的说明。 */
const placeholderNote = /待核实|拟议：|冲突待确认：/u;
const treeHeader = "目录树（探测生成，已忽略 node_modules、dist、.git 等产物）：";
const workspaceGroupNote = "pnpm workspace 分组";

export interface WorkspaceManifest {
  name?: string;
  description?: string;
  packageManager?: string;
  engines?: string;
  /** 合并 dependencies 与 devDependencies 后的版本表。 */
  dependencies: Record<string, string>;
}

export interface WorkspacePackage extends WorkspaceManifest {
  /** 工作区相对目录，使用 `/` 分隔。 */
  directory: string;
}

export interface WorkspacePackages {
  root?: WorkspaceManifest;
  packages: WorkspacePackage[];
}

/** 注释清洗：调用方可注入更严格的敏感内容过滤；默认只拒绝不安全字符。 */
export type NoteSanitizer = (value: string) => string | undefined;

function defaultSanitize(value: string): string | undefined {
  const text = value.trim();
  return text && !unsafeNote.test(text) ? text : undefined;
}

function noteText(value: unknown, sanitize: NoteSanitizer): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = sanitize(value);
  if (!text || placeholderNote.test(text)) return undefined;
  return text.length > limits.noteChars ? `${text.slice(0, limits.noteChars)}…` : text;
}

/** 模型提供的目录注释：path 为相对工作区根的 POSIX 路径，note 为一句话职责说明。 */
export interface DirectoryNote {
  path: string;
  note: string;
}

/** 归一注释路径：反斜杠转正斜杠、去掉 `./` 前缀与尾部 `/`；越界或绝对路径由调用处丢弃。 */
function noteKey(path: string): string {
  return path.replace(/\\/gu, "/").trim().replace(/^\.\//u, "").replace(/\/+$/u, "");
}

function noteMap(notes: readonly DirectoryNote[], sanitize: NoteSanitizer): Map<string, string> {
  // 键为归一后的相对目录路径，值为清洗截断后的注释；同路径只保留首条。
  const result = new Map<string, string>();
  for (const item of notes) {
    if (!item || typeof item.path !== "string" || typeof item.note !== "string") continue;
    const key = noteKey(item.path);
    if (!key || key.startsWith("/") || key.split("/").includes("..")) continue;
    const value = noteText(item.note, sanitize);
    if (value && !result.has(key)) result.set(key, value);
  }
  return result;
}

/**
 * 读取根 pnpm-workspace.yaml 的 packages globs，返回被覆盖的顶层分组目录名；
 * 文件缺失或不可解析时返回空数组，分组注释随之省略（不写死任何仓库的目录名）。
 */
export async function probeWorkspaceGroupNames(workspaceRoot: string, signal?: AbortSignal): Promise<string[]> {
  try {
    signal?.throwIfAborted();
    const raw = await readFile(join(workspaceRoot, "pnpm-workspace.yaml"), "utf8");
    const names = new Set<string>();
    let inPackages = false;
    for (const line of raw.split(/\r?\n/u)) {
      if (/^\S/u.test(line)) {
        inPackages = /^packages\s*:/u.test(line);
        continue;
      }
      if (!inPackages) continue;
      const item = /^\s*-\s*(.+?)\s*$/u.exec(line);
      if (!item) continue;
      const [first] = item[1].replace(/^["']|["']$/gu, "").split("/");
      if (first && !first.includes("*") && !first.startsWith("!")) names.add(first);
    }
    return [...names];
  } catch {
    return [];
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function versions(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const [name, version] of Object.entries(value as Record<string, unknown>)) {
    if (typeof version === "string") result[name] = version;
  }
  return result;
}

async function readManifest(directory: string): Promise<WorkspaceManifest | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const manifest = raw as Record<string, unknown>;
    const engines = manifest.engines && typeof manifest.engines === "object" && !Array.isArray(manifest.engines)
      ? manifest.engines as Record<string, unknown> : undefined;
    return {
      name: text(manifest.name), description: text(manifest.description), packageManager: text(manifest.packageManager),
      engines: text(engines?.node),
      dependencies: { ...versions(manifest.dependencies), ...versions(manifest.devDependencies) },
    };
  } catch {
    return undefined;
  }
}

interface TreeEntry { name: string; isDirectory: boolean }

/** 目录在前、文件在后，各按名称排序，保证同一仓库每次探测结果一致；符号链接与产物目录不进入结果。 */
async function listEntries(directory: string, signal?: AbortSignal): Promise<TreeEntry[]> {
  signal?.throwIfAborted();
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((entry) => (entry.isDirectory() || entry.isFile()) && !skipTreeEntry(entry.name, entry.isDirectory()))
    .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
    .sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name, "en"));
}

/**
 * 遍历根清单与「根 → 组目录 → 包」两级：自身含 package.json 的根级目录是包，
 * 否则其直接子目录中含 package.json 的才视为包（组目录启发式，非 Node 工作区自然降级）。
 */
export async function probeWorkspacePackages(workspaceRoot: string, signal?: AbortSignal): Promise<WorkspacePackages> {
  try {
    signal?.throwIfAborted();
    const root = await readManifest(workspaceRoot);
    if (!root) return { packages: [] };
    const packages: WorkspacePackage[] = [];
    for (const entry of await listEntries(workspaceRoot, signal)) {
      if (!entry.isDirectory) continue;
      const directory = join(workspaceRoot, entry.name);
      const own = await readManifest(directory);
      if (own) {
        packages.push({ ...own, directory: entry.name });
        continue;
      }
      for (const child of await listEntries(directory, signal)) {
        if (!child.isDirectory) continue;
        const manifest = await readManifest(join(directory, child.name));
        if (manifest) packages.push({ ...manifest, directory: `${entry.name}/${child.name}` });
      }
    }
    return { root, packages };
  } catch {
    return { packages: [] };
  }
}

interface TreeContext {
  lines: string[];
  /** 已发现但因配额或行数上限未列出的条目数。 */
  omitted: number;
  budget: number;
  rootOnly: boolean;
  packages: Map<string, WorkspacePackage>;
  /** 键为相对目录路径，值为模型提供且已清洗的注释。 */
  notes: Map<string, string>;
  /** pnpm-workspace.yaml 覆盖的顶层分组目录名。 */
  groups: ReadonlySet<string>;
  sanitize: NoteSanitizer;
  signal?: AbortSignal;
}

async function listLevel(directory: string, relative: string, prefix: string, depth: number, cap: number,
  context: TreeContext): Promise<void> {
  const entries = await listEntries(directory, context.signal);
  const shown = entries.slice(0, cap);
  context.omitted += entries.length - shown.length;
  for (const [index, entry] of shown.entries()) {
    if (context.lines.length >= context.budget) {
      context.omitted += shown.length - index;
      return;
    }
    const last = index === shown.length - 1;
    const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
    const manifest = context.packages.get(childRelative);
    // 确定性注释优先：包用 description/name，workspace 分组用 yaml 可核实的中性说明，其余目录才用模型注释。
    const note = manifest ? noteText(manifest.description ?? manifest.name, context.sanitize)
      : entry.isDirectory && depth === 0 && context.groups.has(entry.name) ? workspaceGroupNote
      : entry.isDirectory ? context.notes.get(childRelative) : undefined;
    const label = `${entry.name}${entry.isDirectory ? "/" : ""}`;
    context.lines.push(`${prefix}${last ? "└── " : "├── "}${label}${note ? `  # ${note}` : ""}`);
    if (!entry.isDirectory || context.rootOnly) continue;
    const childPrefix = prefix + (last ? "    " : "│   ");
    const childDirectory = join(directory, entry.name);
    if (manifest) {
      // 包目录展开一层入口（src/、package.json 等）；src/ 再展开一层仅目录子项，不列其下文件。
      await listLevel(childDirectory, childRelative, childPrefix, depth + 1, limits.packageEntries, context);
    } else if (entry.name === "src" && context.packages.has(relative)) {
      const subdirectories = (await listEntries(childDirectory, context.signal)).filter((child) => child.isDirectory);
      const shown = subdirectories.slice(0, limits.srcSubdirectories);
      context.omitted += subdirectories.length - shown.length;
      for (const [subIndex, child] of shown.entries()) {
        if (context.lines.length >= context.budget) {
          context.omitted += shown.length - subIndex;
          break;
        }
        const subLast = subIndex === shown.length - 1;
        const subNote = context.notes.get(`${childRelative}/${child.name}`);
        context.lines.push(`${childPrefix}${subLast ? "└── " : "├── "}${child.name}/${subNote ? `  # ${subNote}` : ""}`);
      }
    } else if (depth === 0) {
      const group = (await listEntries(childDirectory, context.signal))
        .some((child) => child.isDirectory && context.packages.has(`${childRelative}/${child.name}`));
      if (group) await listLevel(childDirectory, childRelative, childPrefix, depth + 1, limits.groupEntries, context);
    }
  }
}

export interface DirectoryTreeOptions {
  /** 正文行数上限（不含标题行与省略提示行）；<= 0 时只列根目录一层。 */
  maxLines?: number;
  manifest?: WorkspaceManifest;
  packages?: readonly WorkspacePackage[];
  /** 模型提供的目录注释；只有路径命中本次生成的树时才附加。 */
  directoryNotes?: readonly DirectoryNote[];
  /** pnpm workspace 分组目录名；缺省时读取根 pnpm-workspace.yaml 探测。 */
  workspaceGroups?: readonly string[];
  sanitizeNote?: NoteSanitizer;
}

/** 返回第 3 章的目录树条目文本（不含 `- ` 前缀）；首行为说明，末行可能为真实计数的省略提示。 */
export async function probeDirectoryTree(workspaceRoot: string, options: DirectoryTreeOptions = {},
  signal?: AbortSignal): Promise<string[]> {
  const maxLines = options.maxLines ?? limits.maxLines;
  const rootOnly = maxLines <= 0;
  const sanitize = options.sanitizeNote ?? defaultSanitize;
  const context: TreeContext = {
    lines: [], omitted: 0, budget: rootOnly ? limits.rootEntries + 1 : maxLines, rootOnly,
    // 键为工作区相对目录，值为该目录的 package.json 探测结果。
    packages: new Map((options.packages ?? []).map((item) => [item.directory, item])),
    notes: noteMap(options.directoryNotes ?? [], sanitize),
    groups: new Set(options.workspaceGroups ?? (rootOnly ? [] : await probeWorkspaceGroupNames(workspaceRoot, signal))),
    sanitize, signal,
  };
  const rootNote = noteText(options.manifest?.description ?? options.manifest?.name, sanitize);
  context.lines.push(rootNote ? `.  # ${rootNote}` : ".");
  await listLevel(workspaceRoot, "", "", 0, limits.rootEntries, context);
  if (context.omitted > 0) context.lines.push(`…（其余 ${context.omitted} 项未列出）`);
  return [treeHeader, ...context.lines];
}

/** 包职责、依赖方向与反向依赖禁令：只写 package.json 能核实的工作区内部依赖。 */
export function packageSummaryEntries(packages: readonly WorkspacePackage[], sanitizeNote: NoteSanitizer = defaultSanitize): string[] {
  if (!packages.length) return [];
  // 键为包名，值为该包；同名包只保留首个，避免依赖指向歧义。
  const byName = new Map<string, WorkspacePackage>();
  for (const item of packages) if (item.name && !byName.has(item.name)) byName.set(item.name, item);
  const entries: string[] = [];
  const edges: Array<readonly [string, string]> = [];
  for (const item of packages) {
    const internal = Object.keys(item.dependencies).filter((name) => byName.has(name) && byName.get(name) !== item)
      .sort((a, b) => a.localeCompare(b, "en"));
    const description = noteText(item.description, sanitizeNote);
    const label = item.name ? `${item.directory}（${item.name}）` : item.directory;
    entries.push(`包职责：${label}${description ? `：${description}` : ""}；${internal.length ? `依赖：${internal.join("、")}` : "无工作区内部依赖"}`);
    for (const name of internal) edges.push([item.directory, byName.get(name)!.directory]);
  }
  if (!edges.length) return entries;
  entries.push(`依赖方向：${edges.map(([from, to]) => `${from} → ${to}`).join("；")}`);
  const seen = new Set(edges.map(([from, to]) => `${from}→${to}`));
  const cycles = new Set<string>();
  for (const [from, to] of edges) {
    if (seen.has(`${to}→${from}`)) cycles.add([from, to].sort((a, b) => a.localeCompare(b, "en")).join(" ↔ "));
  }
  if (cycles.size) entries.push(`${PENDING_CONFLICT_PREFIX}检测到循环依赖 ${[...cycles].join("、")}`);
  else entries.push("禁止反向依赖：被依赖的包不得 import 依赖它的包（上列边均为单向）");
  return entries;
}

/**
 * 按行数阶梯组装第 3 章并校验整份总档：首个通过格式与注入预算的版本即最终正文，
 * 保证速览与其余章节优先保留；全部失败时返回最后一次的校验结果供调用方报告原因。
 * 树有真实条目（标题与根行之外）时不再输出与树重复的「仓库定位」条目；
 * 树探测为空（无根 package.json 或 readdir 失败）时保留 located 兜底，避免信息丢失。
 */
export async function composeWorkspaceDirectorySection(
  workspaceRoot: string,
  manifests: WorkspacePackages,
  located: readonly string[],
  compose: (directory: readonly string[]) => string,
  validate: (source: string) => ProjectInformationSnapshot,
  sanitizeNote: NoteSanitizer = defaultSanitize,
  signal?: AbortSignal,
  directoryNotes: readonly DirectoryNote[] = [],
): Promise<{ source: string } | { reason: string }> {
  const summary = packageSummaryEntries(manifests.packages, sanitizeNote);
  const workspaceGroups = await probeWorkspaceGroupNames(workspaceRoot, signal);
  let reason = "草稿超过注入预算，须缩短后重新确认";
  for (const maxLines of TREE_LINE_LADDER) {
    signal?.throwIfAborted();
    const tree = await probeDirectoryTree(workspaceRoot,
      { maxLines, manifest: manifests.root, packages: manifests.packages, directoryNotes, workspaceGroups, sanitizeNote }, signal);
    const source = compose(tree.length > 2 ? [...tree, ...summary] : [...located, ...tree, ...summary]);
    const snapshot = validate(source);
    if (snapshot.status === "available" && !snapshot.omitted) return { source };
    if (snapshot.status !== "available") reason = snapshot.reason;
  }
  return { reason };
}
