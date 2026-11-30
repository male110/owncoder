import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ChatCompletionOpts } from "@owncoder/llm";
import { formatWithLines, normalizeRel } from "./harness/tools/shared.ts";

export const DRAFT_EXPLORATION_LIMITS = Object.freeze({
  argumentBytes: Number.MAX_SAFE_INTEGER,
  scriptArgumentBytes: Number.MAX_SAFE_INTEGER,
  scannedEntries: Number.MAX_SAFE_INTEGER,
  returnedEntries: Number.MAX_SAFE_INTEGER,
  fileBytes: Number.MAX_SAFE_INTEGER,
  fileLines: Number.MAX_SAFE_INTEGER,
  totalFileBytes: Number.MAX_SAFE_INTEGER,
  resultBytes: Number.MAX_SAFE_INTEGER,
  totalResultBytes: Number.MAX_SAFE_INTEGER,
});

const referenceName = /^(?:agents|claude)\.md$/iu;

const tools: NonNullable<ChatCompletionOpts["tools"]> = [
  {
    type: "function", readOnly: true,
    function: {
      name: "list_dir",
      description: "完整列出工作区目录的直接子项；默认根目录 .。支持 path / file_path / dir_path / directory / dir / cwd / root 参数。",
      parameters: {
        type: "object", additionalProperties: true,
        properties: {
          path: { type: "string", description: "工作区路径；根目录为 ." },
          file_path: { type: "string" }, dir_path: { type: "string" }, directory: { type: "string" },
        },
      },
    },
  },
  {
    type: "function", readOnly: true,
    function: {
      name: "read_file",
      description: "读取工作区任意文本文件。支持 path / file_path 等参数；offset（起始行，从 1 开始）与 limit（行数）均为可选，省略时读取全文。",
      parameters: {
        type: "object", additionalProperties: true,
        properties: {
          path: { type: "string", description: "工作区文件路径" },
          file_path: { type: "string" }, dir_path: { type: "string" }, directory: { type: "string" },
          max_results: { type: "integer", minimum: 1, description: "limit 的别名" },
          maxResults: { type: "integer", minimum: 1, description: "limit 的别名" },
          head_limit: { type: "integer", minimum: 1, description: "limit 的别名" },
          headLimit: { type: "integer", minimum: 1, description: "limit 的别名" },
          offset: { type: "integer", minimum: 1, description: "可选，起始行（从 1 开始）" },
          limit: { type: "integer", minimum: 1, description: "可选，最多读取的行数" },
        },
      },
    },
  },
  {
    type: "function", readOnly: true,
    function: {
      name: "grep",
      description: "在工作区文件内容中搜索正则或字面文本。path / file_path 默认为根目录 .；pattern 必填，query 是其别名。结果按 路径:行号:内容 返回，limit 为最多返回的匹配数，省略或 0 表示不限。",
      parameters: {
        type: "object", additionalProperties: true,
        properties: {
          pattern: { type: "string", description: "要搜索的正则或文本" },
          query: { type: "string", description: "pattern 的别名" },
          path: { type: "string", description: "工作区文件或目录路径，默认 ." },
          file_path: { type: "string" }, dir_path: { type: "string" }, directory: { type: "string" },
          limit: { type: "integer", minimum: 0, description: "最多返回的匹配数，0 表示不限" },
          max_results: { type: "integer", minimum: 0, description: "limit 的别名" },
          maxResults: { type: "integer", minimum: 0, description: "limit 的别名" },
          head_limit: { type: "integer", minimum: 0, description: "limit 的别名" },
          headLimit: { type: "integer", minimum: 0, description: "limit 的别名" },
          ignore_case: { type: "boolean", description: "是否忽略大小写，默认 true" },
        },
        anyOf: [{ required: ["pattern"] }, { required: ["query"] }],
      },
    },
  },
];

const toolNames = new Set(tools.map((tool) => tool.function.name));

interface DraftResult { ok: boolean; output: string }
interface DraftPath { target: string; info: Stats }
interface DraftDirectoryEvidence { directory: string; identity: Stats; facts: readonly string[]; hasProject: boolean }
interface ListedEntry { key: string; label: string; kind: "file" | "directory"; size: number }
interface DraftExplorationOptions {
  workspaceRoot: string;
  signal?: AbortSignal;
  scrub: (text: string, maxBytes: number) => string;
}

class EvidenceError extends Error {}

function formatToolError(error: unknown): string {
  if (error && typeof error === "object") {
    const err = error as { code?: unknown; message?: unknown };
    const code = typeof err.code === "string" && err.code ? err.code : "";
    const msg = typeof err.message === "string" && err.message ? err.message : String(error);
    if (code && !msg.startsWith(code)) return `${code}: ${msg}`;
    return msg || "未知错误对象";
  }
  return String(error) || "未知错误";
}

function visibleComponent(name: string): boolean {
  return !!name && name !== ".." && name !== ".";
}

function draftPathKey(input: unknown, directory: boolean): string | undefined {
  if (typeof input !== "string" || !input.trim()) return;
  const key = input.trim().replace(/\\/gu, "/");
  if (key === "." || key === "./") return directory ? "." : undefined;
  return key;
}

function pickStringArg(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function pickNonnegativeIntArg(args: Record<string, unknown>, keys: readonly string[], fallback: number): number {
  const key = keys.find((candidate) => args[candidate] !== undefined);
  if (!key) return fallback;
  const raw = args[key];
  const value = typeof raw === "string" && /^\d+$/u.test(raw.trim()) ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new EvidenceError(`${key} 必须是非负安全整数，收到 ${String(raw)}`);
  }
  return value;
}

function pickOptionalCount(args: Record<string, unknown>, keys: readonly string[]): number | undefined {
  return keys.some((key) => args[key] !== undefined) ? pickNonnegativeIntArg(args, keys, 0) : undefined;
}

function pickPositiveIntArg(args: Record<string, unknown>, keys: readonly string[]): number | undefined {
  const value = pickOptionalCount(args, keys);
  if (value === 0) throw new EvidenceError(`${keys[0]} 必须是正整数，收到 0`);
  return value;
}

const PATH_ARG_KEYS = ["path", "file_path", "filePath", "dir_path", "dirPath", "dir", "directory", "cwd", "root"] as const;
const OFFSET_ARG_KEYS = ["offset", "start", "start_line", "startLine"] as const;
const LIMIT_ARG_KEYS = ["limit", "max_lines", "maxLines", "lines", "count", "max_results", "maxResults", "head_limit", "headLimit"] as const;
const END_ARG_KEYS = ["end", "end_line", "endLine"] as const;
const PATTERN_ARG_KEYS = ["pattern", "query"] as const;
const IGNORE_CASE_ARG_KEYS = ["ignore_case", "ignoreCase"] as const;

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.ino !== 0 && a.dev === b.dev && a.ino === b.ino;
}

function sameFile(a: Stats, b: Stats): boolean {
  return b.isFile() && sameIdentity(a, b)
    && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function resolveDraftEvidencePath(root: DraftPath, workspaceRoot: string, key: string, signal?: AbortSignal, realpathCache?: Map<string, { resolved: string; info: Stats }>) {
  signal?.throwIfAborted();
  const rootNow = await lstat(root.target);
  signal?.throwIfAborted();
  if (!rootNow.isDirectory() || !sameIdentity(root.info, rootNow) || await realpath(workspaceRoot) !== root.target) {
    throw new EvidenceError("工作区路径已变化或无法验证");
  }
  signal?.throwIfAborted();
  let target = root.target;
  let info = rootNow;
  const ancestors: Stats[] = [rootNow];
  const requested = resolve(root.target, key);
  const rel = relative(root.target, requested);
  if (isAbsolute(rel) || rel.split(/[/\\]/u).includes("..")) throw new EvidenceError(`路径超出工作区：${key}`);
  const parts = rel ? rel.split(/[/\\]/u) : [];
  for (const [index, part] of parts.entries()) {
    // 会话内缓存逐级 realpath 结果（键为绝对输入路径）；命中时先核对该路径段身份未变，
    // 目录被替换为链接等身份变化会使缓存失效并重新 realpath，逃逸校验与身份 stat 仍每次执行，安全边界不放宽。
    const input = join(target, part);
    const cached = realpathCache?.get(input);
    let resolved: string | undefined;
    if (cached && sameIdentity(cached.info, await lstat(input))) resolved = cached.resolved;
    if (resolved === undefined) {
      resolved = await realpath(input);
      realpathCache?.set(input, { resolved, info: await lstat(input) });
    }
    target = resolved;
    const actualRel = relative(root.target, target);
    if (isAbsolute(actualRel) || actualRel.split(/[/\\]/u).includes("..")) throw new EvidenceError(`路径超出工作区（链接目标）：${key}`);
    info = await stat(target);
    signal?.throwIfAborted();
    if (index < parts.length - 1) {
      if (!info.isDirectory()) throw new EvidenceError("父路径不是目录");
      ancestors.push(info);
    }
  }
  return { target, info, ancestors };
}

function sameDirectory(a: Stats, b: Stats): boolean {
  return b.isDirectory() && sameIdentity(a, b) && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function sameAncestors(before: readonly Stats[], after: readonly Stats[]): boolean {
  return before.length === after.length && before.every((info, index) => sameDirectory(info, after[index]!));
}

export function createDraftExplorationSession({ workspaceRoot, signal, scrub }: DraftExplorationOptions) {
  let root: DraftPath | undefined;
  // 键为成功列出的目录路径（根为 .），值为其身份与已回送的直接子项证据。
  const listed = new Map<string, DraftDirectoryEvidence>();
  // 键为逐级解析的绝对输入路径，值为其 realpath 结果与该路径段 lstat 身份；命中须身份未变，不替代逃逸与身份校验。
  const realpathCache = new Map<string, { resolved: string; info: Stats }>();

  async function ensureRoot(): Promise<DraftPath> {
    if (root) return root;
    const target = await realpath(workspaceRoot);
    signal?.throwIfAborted();
    root = { target, info: await lstat(target) };
    return root;
  }

  async function locate(currentRoot: DraftPath, key: string) {
    return resolveDraftEvidencePath(currentRoot, workspaceRoot, key, signal, realpathCache);
  }

  async function listDirectory(key: string) {
    const currentRoot = await ensureRoot();
    const before = await locate(currentRoot, key);
    if (!before.info.isDirectory()) throw new EvidenceError(`目标不是普通目录：${key}`);
    signal?.throwIfAborted();
    const dir = await opendir(before.target);
    const entries: ListedEntry[] = [];
    let hasProject = false;
    try {
      const opened = await locate(currentRoot, key);
      if (!sameDirectory(before.info, opened.info) || !sameAncestors(before.ancestors, opened.ancestors)) {
        throw new EvidenceError("打开目录时路径已变化");
      }
      while (true) {
        signal?.throwIfAborted();
        const entry = await dir.read();
        signal?.throwIfAborted();
        if (!entry) break;
        if (!visibleComponent(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
        // 自动生成留下的 .owncoder 状态不能让空工作区看起来像已有项目。
        const isOwncoderDirectory = key === "." && entry.isDirectory() && entry.name.toLowerCase() === ".owncoder";
        if (!isOwncoderDirectory && (!entry.isFile() || !referenceName.test(entry.name))) hasProject = true;
        const kind = entry.isDirectory() ? "directory" : "file";
        const size = kind === "file" ? (await lstat(join(before.target, entry.name))).size : 0;
        const label = kind === "directory" ? `${entry.name}/` : `${entry.name} (${size}B)`;
        entries.push({ key: normalizeRel(currentRoot.target, join(before.target, entry.name)), label, kind, size });
      }
    } finally {
      await dir.close();
    }
    const output = entries.map(({ label }) => label).join("\n") || "[没有可列出的条目]";
    const after = await locate(currentRoot, key);
    if (!sameDirectory(before.info, after.info) || !sameAncestors(before.ancestors, after.ancestors)) {
      throw new EvidenceError("列目录期间路径或内容已变化");
    }
    return { output, shown: entries, root: currentRoot, identity: after.info, hasProject };
  }

  async function readFile(key: string, offsetInput: unknown, limitInput: unknown): Promise<string> {
    const offset = offsetInput === undefined ? 1 : offsetInput;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 1) {
      throw new EvidenceError(`read_file 需要有效的正整数起始行，收到 offset=${String(offsetInput)}`);
    }
    if (limitInput !== undefined && (typeof limitInput !== "number" || !Number.isSafeInteger(limitInput) || limitInput < 1)) {
      throw new EvidenceError(`read_file 需要有效的正整数行数，收到 limit=${String(limitInput)}`);
    }

    const currentRoot = await ensureRoot();
    const before = await locate(currentRoot, key);
    const { info } = before;
    if (!info.isFile()) {
      throw new EvidenceError(`目标不是普通文件：${key}`);
    }
    const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
    signal?.throwIfAborted();
    const handle = await open(before.target, flags);
    const data = Buffer.alloc(info.size);
    try {
      signal?.throwIfAborted();
      const opened = await handle.stat();
      const named = await locate(currentRoot, key);
      if (!sameFile(info, opened) || !sameFile(info, named.info) || !sameAncestors(before.ancestors, named.ancestors)) {
        throw new EvidenceError("打开文件时路径或文件已变化");
      }
      for (let position = 0; position < data.length;) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(data, position, Math.min(8192, data.length - position), position);
        signal?.throwIfAborted();
        if (!bytesRead) throw new EvidenceError("读取期间文件大小已变化");
        position += bytesRead;
      }
      const after = await locate(currentRoot, key);
      signal?.throwIfAborted();
      if (!sameFile(info, await handle.stat()) || !sameFile(info, after.info) || !sameAncestors(before.ancestors, after.ancestors)) {
        throw new EvidenceError("读取期间路径或文件已变化");
      }
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data).replace(/\r\n?/gu, "\n");
    const lines = scrub(text, Infinity).split("\n");
    if (offset > lines.length) throw new EvidenceError(`起始行 ${offset} 超出文件总行数 ${lines.length}：${key}`);
    const slice = limitInput === undefined ? lines.slice(offset - 1) : lines.slice(offset - 1, offset - 1 + (limitInput as number));
    return formatWithLines(slice.join("\n"), offset);
  }

  /** grep 保守跳过阈值：超过 2MB 的文件不做全文搜索（read_file 仍可完整读取）。 */
  const GREP_MAX_FILE_BYTES = 2 * 1024 * 1024;
  const GREP_READ_CONCURRENCY = 8;

  async function grep(key: string, pattern: string, limit: number, ignoreCase: boolean): Promise<string> {
    const currentRoot = await ensureRoot();
    const expression = new RegExp(pattern, ignoreCase ? "iu" : "u");
    // 按遍历顺序收集文件键与跳过标注，读取并发执行但命中仍按原顺序回填，输出与串行版一致。
    const fileKeys: string[] = [];
    const skipped: string[] = [];

    async function collect(directoryKey: string): Promise<void> {
      const directory = await locate(currentRoot, directoryKey);
      if (!directory.info.isDirectory()) {
        if (directory.info.size > GREP_MAX_FILE_BYTES) {
          skipped.push(`${directoryKey}（超过 ${GREP_MAX_FILE_BYTES} 字节，grep 已跳过；可用 read_file 读取）`);
          return;
        }
        fileKeys.push(directoryKey);
        return;
      }
      const dir = await opendir(directory.target);
      try {
        while (true) {
          signal?.throwIfAborted();
          const entry = await dir.read();
          signal?.throwIfAborted();
          if (!entry) break;
          if (!visibleComponent(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
          await collect(normalizeRel(currentRoot.target, join(directory.target, entry.name)));
        }
      } finally {
        await dir.close();
      }
      const after = await locate(currentRoot, directoryKey);
      if (!sameDirectory(directory.info, after.info) || !sameAncestors(directory.ancestors, after.ancestors)) {
        throw new EvidenceError("搜索目录期间路径或内容已变化");
      }
    }

    await collect(key);
    // 键为文件在遍历序中的下标，值为该文件的命中或跳过标注；组装时按序截断到 limit，与串行版输出一致。
    const perFile = new Map<number, { found?: string[]; skip?: string }>();
    let cursor = 0;
    let collected = 0;
    const reached = () => limit > 0 && collected >= limit;
    async function worker(): Promise<void> {
      while (!reached()) {
        signal?.throwIfAborted();
        const index = cursor++;
        if (index >= fileKeys.length) return;
        const fileKey = fileKeys[index]!;
        let text: string;
        try {
          text = await readFile(fileKey, 1, undefined);
        } catch (error) {
          if (signal?.aborted) throw error;
          // 非 UTF-8（二进制）文件无法按文本搜索：显式标注跳过，避免被误读为无命中。
          if (error instanceof TypeError) {
            perFile.set(index, { skip: `${fileKey}（非 UTF-8 文本，grep 已跳过）` });
            continue;
          }
          throw error;
        }
        if (text.includes("\u0000")) {
          perFile.set(index, { skip: `${fileKey}（含 NUL 字节，疑似二进制，grep 已跳过）` });
          continue;
        }
        const found: string[] = [];
        for (const line of text.split("\n")) {
          const match = /^\s*(\d+)\|(.*)$/u.exec(line);
          if (!match || !expression.test(match[2]!)) continue;
          found.push(`${fileKey}:${match[1]}:${match[2]}`);
          if (limit > 0 && found.length >= limit) break;
        }
        perFile.set(index, { found });
        collected += found.length;
      }
    }
    await Promise.all(Array.from({ length: Math.min(GREP_READ_CONCURRENCY, fileKeys.length) }, () => worker()));
    const matches: string[] = [];
    for (let index = 0; index < fileKeys.length; index++) {
      const entry = perFile.get(index);
      if (!entry) break;
      if (entry.skip) { skipped.push(entry.skip); continue; }
      const found = entry.found ?? [];
      const remaining = limit > 0 ? limit - matches.length : found.length;
      matches.push(...found.slice(0, remaining));
      if (limit > 0 && matches.length >= limit) break;
    }
    const output = matches.join("\n") || "No matches";
    return skipped.length ? `${output}\n[已跳过的文件]\n${skipped.join("\n")}` : output;
  }

  /** 预加载目录树时跳过的产物/状态目录（仅影响展示与递归，不影响 list_dir 工具本身的完整 listing）。 */
  const PRELOAD_IGNORED_DIRECTORY = /^(?:node_modules|dist|out|build|coverage|\.git|\.owncoder)$/iu;
  const PRELOAD_MAX_DEPTH = 13;
  const PRELOAD_MAX_ENTRIES = 200;
  // 键为预加载时已完整注入（未省略条目、未被排除）的目录路径（根为 .），值为其注入时的完整 listing 快照；
  // list_dir 命中即复用快照不再读盘。被排除、深度到顶未展开、条目被省略的目录不记入，仍走真实 listing。
  const injectedListings = new Map<string, Awaited<ReturnType<typeof listDirectory>>>();

  /**
   * 起草前确定性预生成目录树：复用 listDirectory 的真实 listing 与安全校验，
   * 成功列出的目录同样记入证据（rootListed 门禁随之满足）。深度/条目超限处显式标注，供模型补查。
   * 根目录列出失败时返回 undefined，回退为模型自行探索。
   */
  async function preloadDirectoryTree(): Promise<string | undefined> {
    const lines: string[] = ["."];
    const record = (key: string, result: Awaited<ReturnType<typeof listDirectory>>) => {
      listed.set(key, { directory: key, identity: result.identity, facts: result.shown.map(({ label }) => label), hasProject: result.hasProject });
    };
    const render = async (key: string, result: Awaited<ReturnType<typeof listDirectory>>, prefix: string, depth: number): Promise<void> => {
      const entries = result.shown.filter((entry) => entry.kind !== "directory" || !PRELOAD_IGNORED_DIRECTORY.test(entry.label.replace(/\/+$/u, "")));
      const shown = entries.slice(0, PRELOAD_MAX_ENTRIES);
      const omitted = entries.length - shown.length;
      // 仅缓存自身 listing 完整（无条目省略）的目录；其子目录是否被排除/超深不影响本层 listing 的完整性。
      if (omitted === 0) injectedListings.set(key, result);
      for (const [index, entry] of shown.entries()) {
        signal?.throwIfAborted();
        const last = index === shown.length - 1 && omitted === 0;
        lines.push(`${prefix}${last ? "└──" : "├──"} ${entry.label}`);
        if (entry.kind !== "directory") continue;
        const childPrefix = prefix + (last ? "    " : "│   ");
        if (depth + 1 >= PRELOAD_MAX_DEPTH) {
          lines.push(`${childPrefix}└── …（达到深度上限未展开，可用 list_dir 补查）`);
          continue;
        }
        try {
          const child = await listDirectory(entry.key);
          record(entry.key, child);
          await render(entry.key, child, childPrefix, depth + 1);
        } catch (error) {
          if (signal?.aborted) throw error;
          lines.push(`${childPrefix}└── …（列出失败，可用 list_dir 补查）`);
        }
      }
      if (omitted > 0) lines.push(`${prefix}└── …（其余 ${omitted} 条已省略，可用 list_dir 补查）`);
    };
    try {
      const rootListing = await listDirectory(".");
      record(".", rootListing);
      await render(".", rootListing, "", 0);
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
    return lines.join("\n");
  }

  /** deferEvidence 供轮内并发执行使用：list_dir 证据不立即提交，由调用方按原调用顺序回放 commit。 */
  async function execute(name: string, rawArguments: string, deferEvidence = false): Promise<DraftResult & { commit?: () => void }> {
    signal?.throwIfAborted();
    let receivedKeys = "(参数尚未解析)";
    const emit = (text: string, ok: boolean): DraftResult => {
      signal?.throwIfAborted();
      return { ok, output: text };
    };
    try {
      if (!toolNames.has(name)) throw new EvidenceError(`未知工具 ${name}；可用工具：${[...toolNames].join(", ")}`);
      let args: Record<string, unknown>;
      try {
        if (typeof rawArguments !== "string") throw new Error("参数必须是 JSON 字符串");
        const parsed: unknown = JSON.parse(rawArguments || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("参数必须是 JSON 对象");
        }
        args = parsed as Record<string, unknown>;
      } catch (err) {
        throw new EvidenceError(`${name} 参数解析失败：${formatToolError(err)}`);
      }
      receivedKeys = Object.keys(args).join(", ") || "(无)";
      if (PATH_ARG_KEYS.some((key) => args[key] !== undefined) && !pickStringArg(args, PATH_ARG_KEYS)) {
        throw new EvidenceError(`${name} 路径参数必须是非空字符串`);
      }
      const rawPath = pickStringArg(args, PATH_ARG_KEYS) ?? (name === "list_dir" || name === "grep" ? "." : undefined);
      if (!rawPath) {
        throw new EvidenceError(`${name} 缺少 path 参数，收到 keys: ${Object.keys(args).join(", ") || "(无)"}`);
      }
      const key = draftPathKey(rawPath, name === "list_dir" || name === "grep");
      if (!key) throw new EvidenceError(`${name} 收到无效的工作区相对路径：${rawPath}`);
      if (name === "read_file") {
        const offset = pickPositiveIntArg(args, OFFSET_ARG_KEYS);
        let limit = pickPositiveIntArg(args, LIMIT_ARG_KEYS);
        if (limit === undefined) {
          const end = pickPositiveIntArg(args, END_ARG_KEYS);
          if (end !== undefined) limit = Math.max(1, end - (offset ?? 1) + 1);
        }
        return emit(await readFile(key, offset, limit), true);
      }
      if (name === "grep") {
        const pattern = pickStringArg(args, PATTERN_ARG_KEYS);
        if (!pattern) throw new EvidenceError("grep 缺少 pattern 或 query 参数");
        const limit = pickOptionalCount(args, LIMIT_ARG_KEYS) ?? 0;
        const rawIgnoreCase = args[IGNORE_CASE_ARG_KEYS.find((candidate) => args[candidate] !== undefined) ?? ""];
        if (rawIgnoreCase !== undefined && typeof rawIgnoreCase !== "boolean") {
          throw new EvidenceError(`ignore_case 必须是布尔值，收到 ${String(rawIgnoreCase)}`);
        }
        return emit(await grep(key, pattern, limit, rawIgnoreCase ?? true), true);
      }
      // 已完整注入的目录直接复用预加载快照，不再读盘；locate 的逃逸/符号链接/身份安全校验仍每次照常执行。
      const cached = injectedListings.get(key);
      let result: Awaited<ReturnType<typeof listDirectory>>;
      if (cached) {
        const currentRoot = await ensureRoot();
        const checked = await locate(currentRoot, key);
        if (!checked.info.isDirectory()) throw new EvidenceError(`目标不是普通目录：${key}`);
        result = cached;
      } else {
        result = await listDirectory(key);
      }
      const message = emit(result.output, true);
      const commit = () => listed.set(key, { directory: key, identity: result.identity, facts: result.shown.map(({ label }) => label), hasProject: result.hasProject });
      if (deferEvidence) return { ...message, commit };
      commit();
      return message;
    } catch (error) {
      if (signal?.aborted) throw error;
      const detail = formatToolError(error);
      return emit(scrub(`${name} 执行失败（参数键：${receivedKeys}）：${detail}`, Infinity), false);
    }
  }

  return {
    tools,
    execute,
    preloadDirectoryTree,
    get rootListed() { return listed.has("."); },
    get exhausted() { return false; },
    getEvidence() {
      const workspace = listed.get(".") ?? [...listed.values()][0];
      if (!root || !workspace) return;
      return { root, workspace, children: [...listed.values()].filter(({ directory }) => directory !== workspace.directory) };
    },
  };
}
