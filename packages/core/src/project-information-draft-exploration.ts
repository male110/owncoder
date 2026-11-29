import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ChatCompletionOpts } from "@owncoder/llm";
import { BUILTIN_WORKFLOW } from "@owncoder/settings";
import { READ_TOOL_DEFS } from "./harness/enhanced-tools/read-tools.ts";
import type { ToolContext } from "./harness/tools/types.ts";
import { toolGlob } from "./harness/tools/glob.ts";
import { toolGrep } from "./harness/tools/grep.ts";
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
];

/** 搜索语义复用主 harness；探索层不启用忽略规则或默认额度。 */
for (const name of ["glob", "grep"]) {
  const def = READ_TOOL_DEFS.find((item) => item.function.name === name)!;
  const parameters = def.function.parameters as { properties: Record<string, unknown> };
  tools.push({
    ...def,
    readOnly: true,
    function: {
      ...def.function,
      description: name === "glob"
        ? "按 glob 模式查找工作区文件；不忽略目录、不限制结果数量。路径默认 .，支持 path/file_path/dir_path/directory，模式支持 pattern/glob/query。"
        : "搜索工作区文本文件；不限制文件大小或结果数量，不启用忽略规则。路径默认 .，支持 path/file_path/dir_path/directory，模式支持 pattern/query；支持输出模式、文件类型、上下文、分页与跨行搜索。",
      parameters: {
        type: "object", additionalProperties: true,
        properties: {
          ...parameters.properties,
          path: { type: "string" }, file_path: { type: "string" },
          dir_path: { type: "string" }, directory: { type: "string" },
          pattern: { type: "string" }, query: { type: "string" },
          max_results: { type: "integer", minimum: 0, description: "可选；0 或省略表示不限" },
          maxResults: { type: "integer", minimum: 0, description: "max_results 的别名" },
          head_limit: { type: "integer", minimum: 0, description: "可选；0 或省略表示不限" },
          headLimit: { type: "integer", minimum: 0, description: "head_limit 的别名" },
          limit: { type: "integer", minimum: 0, description: "结果数量，0 表示不限" },
          offset: { type: "integer", minimum: 0, description: "跳过的结果数量" },
        },
      },
    },
  });
}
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
const PATTERN_ARG_KEYS = ["pattern", "glob", "query", "include"] as const;
const OFFSET_ARG_KEYS = ["offset", "start", "start_line", "startLine"] as const;
const LIMIT_ARG_KEYS = ["limit", "max_lines", "maxLines", "lines", "count", "max_results", "maxResults", "head_limit", "headLimit"] as const;
const END_ARG_KEYS = ["end", "end_line", "endLine"] as const;

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.ino !== 0 && a.dev === b.dev && a.ino === b.ino;
}

function sameFile(a: Stats, b: Stats): boolean {
  return b.isFile() && sameIdentity(a, b)
    && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function resolveDraftEvidencePath(root: DraftPath, workspaceRoot: string, key: string, signal?: AbortSignal) {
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
    target = await realpath(join(target, part));
    const actualRel = relative(root.target, target);
    if (isAbsolute(actualRel) || actualRel.split(/[/\\]/u).includes("..")) throw new EvidenceError(`路径超出工作区（链接目标）：${key}`);
    info = await stat(target);
    signal?.throwIfAborted();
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
  // glob/grep/bash/run_script 成功输出的逐行原文，供事实核实做原样子串匹配。
  const observed: string[] = [];

  async function ensureRoot(): Promise<DraftPath> {
    if (root) return root;
    const target = await realpath(workspaceRoot);
    signal?.throwIfAborted();
    root = { target, info: await lstat(target) };
    return root;
  }

  async function locate(currentRoot: DraftPath, key: string) {
    return resolveDraftEvidencePath(currentRoot, workspaceRoot, key, signal);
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
        if (!entry.isFile() || !referenceName.test(entry.name)) hasProject = true;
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

  /** 只提供搜索所需上下文；边界验证在共享搜索实现中执行。 */
  function sharedContext(): ToolContext {
    return { workspaceRoot, signal, workflow: BUILTIN_WORKFLOW } as ToolContext;
  }

  async function runSearchTool(name: string, args: Record<string, unknown>): Promise<DraftResult> {
    const pattern = pickStringArg(args, PATTERN_ARG_KEYS);
    if (!pattern) throw new EvidenceError(`${name} 缺少 pattern 参数`);
    if (PATH_ARG_KEYS.some((key) => args[key] !== undefined) && !pickStringArg(args, PATH_ARG_KEYS)) {
      throw new EvidenceError(`${name} 路径参数必须是非空字符串`);
    }
    const path = pickStringArg(args, PATH_ARG_KEYS) ?? ".";
    const maxResults = pickNonnegativeIntArg(args, ["head_limit", "headLimit", "max_results", "maxResults", "limit"], 0);
    if (name === "glob") {
      return toolGlob(sharedContext(), pattern, path, maxResults, {
        unrestricted: true, offset: pickNonnegativeIntArg(args, ["offset"], 0),
      });
    }
    return toolGrep(sharedContext(), pattern, path, maxResults, {
      unrestricted: true,
      outputMode: (args.output_mode ?? args.outputMode) as "content" | "files_with_matches" | "count" | undefined,
      glob: typeof args.pattern === "string" ? pickStringArg(args, ["glob", "include"]) : undefined,
      type: pickStringArg(args, ["type"]),
      headLimit: maxResults,
      offset: pickNonnegativeIntArg(args, ["offset"], 0),
      beforeContext: pickOptionalCount(args, ["before_context", "beforeContext"]),
      afterContext: pickOptionalCount(args, ["after_context", "afterContext"]),
      context: pickOptionalCount(args, ["context"]),
      ignoreCase: (args.ignore_case ?? args.ignoreCase ?? args.case_insensitive ?? args["-i"]) as boolean | undefined,
      multiline: args.multiline as boolean | undefined,
      showLineNumbers: (args.show_line_numbers ?? args.showLineNumbers) as boolean | undefined,
      onlyMatching: (args.only_matching ?? args.onlyMatching) as boolean | undefined,
    });
  }

  async function execute(name: string, rawArguments: string): Promise<DraftResult> {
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
      if (name === "glob" || name === "grep") {
        const result = await runSearchTool(name, args);
        const message = emit(result.ok ? result.output : `${name} 失败（参数键：${receivedKeys}）：${result.output || "搜索实现未返回详情"}`, result.ok);
        if (result.ok) {
          for (const line of message.output.split("\n")) if (line.trim()) observed.push(line.trim());
        }
        return message;
      }
      if (PATH_ARG_KEYS.some((key) => args[key] !== undefined) && !pickStringArg(args, PATH_ARG_KEYS)) {
        throw new EvidenceError(`${name} 路径参数必须是非空字符串`);
      }
      const rawPath = pickStringArg(args, PATH_ARG_KEYS) ?? (name === "list_dir" ? "." : undefined);
      if (!rawPath) {
        throw new EvidenceError(`${name} 缺少 path 参数，收到 keys: ${Object.keys(args).join(", ") || "(无)"}`);
      }
      const key = draftPathKey(rawPath, name === "list_dir");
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
      const result = await listDirectory(key);
      const message = emit(result.output, true);
      listed.set(key, { directory: key, identity: result.identity, facts: result.shown.map(({ label }) => label), hasProject: result.hasProject });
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
    get rootListed() { return listed.has("."); },
    get exhausted() { return false; },
    getEvidence() {
      const workspace = listed.get(".") ?? [...listed.values()][0];
      if (!root || !workspace) return;
      return { root, workspace, observed, children: [...listed.values()].filter(({ directory }) => directory !== workspace.directory) };
    },
  };
}
