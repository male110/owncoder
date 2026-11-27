import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import type { ChatCompletionOpts } from "@owncoder/llm";
import { BUILTIN_WORKFLOW } from "@owncoder/settings";
import { RUN_SCRIPT_TOOL_DEF } from "./harness/enhanced-tools/sandbox.ts";
import { READ_TOOL_DEFS } from "./harness/enhanced-tools/read-tools.ts";
import { PLAN_BASH_TOOL_DEF } from "./harness/enhanced-tools/edit-tools.ts";
import type { ToolContext } from "./harness/tools/types.ts";
import { isSkipDirName } from "./harness/tools/fs-shared.ts";
import { formatWithLines, normalizeRel } from "./harness/tools/shared.ts";

export const DRAFT_EXPLORATION_LIMITS = Object.freeze({
  argumentBytes: 2048,
  /** 脚本/命令类工具的参数上限：run_script 的 code 需要比路径参数大得多的预算。 */
  scriptArgumentBytes: 16 * 1024,
  scannedEntries: 256,
  returnedEntries: 64,
  fileBytes: 64 * 1024,
  fileLines: 120,
  totalFileBytes: 640 * 1024,
  resultBytes: 8 * 1024,
  totalResultBytes: 32 * 1024,
});

const limits = DRAFT_EXPLORATION_LIMITS;
const truncated = "[结果已截断]";
const minResultBytes = 64;
const unsafeComponent = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069\ufffd]|[. ]$/u;
const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu;
const sensitiveName = /^(?:\.env(?:\.|$)|(?:id_(?:rsa|dsa|ecdsa|ed25519)|kubeconfig|(?:service[-_]?account|(?:client[-_]?)?secrets?|credentials?|passwords?|tokens?))(?:[._-]|$))|\.(?:pem|key|pfx|p12|jks|keystore|kdbx)$/iu;
const binaryName = /\.(?:avif|bmp|gif|ico|jpe?g|png|webp|pdf|zip|gz|bz2|xz|7z|rar|tar|jar|docx?|xlsx?|pptx?|odt|woff2?|ttf|otf|eot|mp[34]|mov|wav|ogg|webm|bin|dll|exe|so|dylib|o|a|class|pyc|wasm|db|sqlite3?)$/iu;
const referenceName = /^(?:agents|claude)\.md$/iu;
const nonText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

const tools: NonNullable<ChatCompletionOpts["tools"]> = [
  {
    type: "function", readOnly: true,
    function: {
      name: "list_dir",
      description: "仅列出工作区内的一级目录项，文件条目附带字节大小。优先读取体积较小、能一次读完的文件；超过单次读取预算的大文件会被截断，尽量避免选择。先列出 .，之后只能列出已返回的子目录。",
      parameters: {
        type: "object", additionalProperties: false, required: ["path"],
        properties: { path: { type: "string", description: "工作区相对路径；根目录为 ." } },
      },
    },
  },
  {
    type: "function", readOnly: true,
    function: {
      name: "read_file",
      description: "读取已列出的一个文本文件的一段内容。支持按行区间读取（offset 起始行、limit 行数）；建议一次请求足够大的区间以覆盖所需内容。",
      parameters: {
        type: "object", additionalProperties: false, required: ["path", "offset", "limit"],
        properties: {
          path: { type: "string", description: "已列出的工作区相对文件路径" },
          offset: { type: "integer", minimum: 1, maximum: limits.fileBytes + 1, description: "起始行（从 1 开始）" },
          limit: { type: "integer", minimum: 1, maximum: limits.fileLines, description: "最多读取的行数" },
        },
      },
    },
  },
];

/** 复用主 harness 的只读工具定义（glob/grep/只读 bash/run_script），描述与参数保持一致。 */
function sharedTool(name: string) {
  const def = [...READ_TOOL_DEFS, PLAN_BASH_TOOL_DEF, RUN_SCRIPT_TOOL_DEF].find((item) => item.function.name === name);
  if (!def) throw new Error(`draft exploration: unknown shared tool "${name}"`);
  return { ...def, readOnly: true };
}

const extraTools = ["glob", "grep", "bash", "run_script"].map(sharedTool);
tools.push(...extraTools);
/** 起草阶段可见的全部工具名；沙箱内层调用同样只允许这些。 */
const toolNames = new Set(tools.map((tool) => tool.function.name));
const scriptTools = new Set(["glob", "grep", "bash", "run_script"]);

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

function visibleComponent(name: string): boolean {
  return !!name && !unsafeComponent.test(name) && !deviceName.test(name)
    && !isSkipDirName(name) && !sensitiveName.test(name);
}

function draftPathKey(input: unknown, directory: boolean): string | undefined {
  if (typeof input !== "string" || Buffer.byteLength(input) > 1024) return;
  if (directory && input === ".") return input;
  const key = input.replace(/\\/gu, "/").replace(/^\.\//u, "");
  const parts = (directory ? key.replace(/\/$/u, "") : key).split("/");
  if (parts.every(visibleComponent)) return parts.join("/");
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.ino !== 0 && a.dev === b.dev && a.ino === b.ino;
}

function sameFile(a: Stats, b: Stats): boolean {
  return b.isFile() && b.nlink === 1 && sameIdentity(a, b)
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
  const parts = key === "." ? [] : key.split("/");
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    const rel = relative(root.target, target);
    if (!rel || isAbsolute(rel) || rel.split(/[/\\]/u).includes("..")) throw new EvidenceError("路径超出工作区");
    info = await lstat(target);
    signal?.throwIfAborted();
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()) || await realpath(target) !== target) {
      throw new EvidenceError("不支持链接或无法验证的路径");
    }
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

function clipResult(text: string, bytes: number): string {
  const data = Buffer.from(text);
  if (data.length <= bytes) return text;
  const suffix = `\n${truncated}`;
  let end = bytes - Buffer.byteLength(suffix);
  if (end <= 0) return bytes >= Buffer.byteLength(truncated) ? truncated : "";
  while ((data[end]! & 0xc0) === 0x80) end--;
  return data.subarray(0, end).toString("utf8") + suffix;
}

function directoryOutput(entries: readonly ListedEntry[], partial: boolean, bytes: number) {
  const text = entries.map(({ label }) => label).join("\n");
  if (!partial && Buffer.byteLength(text) <= bytes) return { output: text || "[没有可列出的条目]", shown: entries };
  let remaining = bytes - Buffer.byteLength(truncated);
  const shown: ListedEntry[] = [];
  for (const entry of entries) {
    remaining -= Buffer.byteLength(entry.label) + 1;
    if (remaining < 0) break;
    shown.push(entry);
  }
  return { output: [...shown.map(({ label }) => label), truncated].join("\n"), shown };
}

export function createDraftExplorationSession({ workspaceRoot, signal, scrub }: DraftExplorationOptions) {
  let root: DraftPath | undefined;
  let fileBytes = 0;
  let resultBytes = 0;
  let executing = false;
  // 键为已回送的工作区相对路径，值为这条目录项授予的访问类型及显示名称。
  const discovered = new Map<string, ListedEntry>();
  // 键为成功列出的目录路径（根为 .），值为其身份与已回送的直接子项证据。
  const listed = new Map<string, DraftDirectoryEvidence>();
  // glob/grep/bash/run_script 成功输出的逐行原文，供事实核实做原样子串匹配。
  const observed: string[] = [];

  // 工具调用次数不设上限；单条与累计结果字节仍受限制，防止异常响应无界增长。
  const availableResultBytes = () => Math.min(limits.resultBytes, limits.totalResultBytes - resultBytes);

  async function locate(currentRoot: DraftPath, key: string) {
    const found = await resolveDraftEvidencePath(currentRoot, workspaceRoot, key, signal);
    const parts = key.split("/");
    for (let i = 1; i < found.ancestors.length; i++) {
      const original = listed.get(parts.slice(0, i).join("/"));
      if (!original || !sameIdentity(original.identity, found.ancestors[i]!)) {
        throw new EvidenceError("已列出的父目录已变化");
      }
    }
    return found;
  }

  async function listDirectory(key: string, budget: number) {
    if (key !== ".") {
      if (!root || discovered.get(key)?.kind !== "directory") throw new EvidenceError("只能列出已返回的子目录");
    } else if (root) {
      throw new EvidenceError("根目录已经列出");
    }

    let currentRoot = root;
    if (!currentRoot) {
      const target = await realpath(workspaceRoot);
      signal?.throwIfAborted();
      currentRoot = { target, info: await lstat(target) };
    }
    const before = await locate(currentRoot, key);
    if (!before.info.isDirectory()) throw new EvidenceError("目标不是普通目录");
    signal?.throwIfAborted();
    // 缓冲大小整除扫描上限，避免最后一批预取超出预算。
    const dir = await opendir(before.target, { bufferSize: 16 });
    const entries: ListedEntry[] = [];
    let reachedEnd = false;
    let omitted = false;
    let hasProject = false;
    try {
      const opened = await locate(currentRoot, key);
      if (!sameDirectory(before.info, opened.info) || !sameAncestors(before.ancestors, opened.ancestors)) {
        throw new EvidenceError("打开目录时路径已变化");
      }
      for (let scanned = 0; scanned < limits.scannedEntries; scanned++) {
        signal?.throwIfAborted();
        const entry = await dir.read();
        signal?.throwIfAborted();
        if (!entry) { reachedEnd = true; break; }
        if (!visibleComponent(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
        if (!entry.isFile() || !referenceName.test(entry.name)) hasProject = true;
        if (entry.isFile() && binaryName.test(entry.name)) continue;
        const kind = entry.isDirectory() ? "directory" : "file";
        // Dirent 不含大小；对文件条目单独 lstat 取字节数，仅用于展示。
        const size = kind === "file" ? (await lstat(join(before.target, entry.name))).size : 0;
        const label = kind === "directory" ? `${entry.name}/` : `${entry.name} (${size}B)`;
        if (scrub(label, Infinity) !== label) continue;
        entries.push({ key: normalizeRel(currentRoot.target, join(before.target, entry.name)), label, kind, size });
      }
    } finally {
      await dir.close();
    }
    // 条目按目录读取的自然顺序返回，仅截断到返回上限，不做任何排序。
    if (entries.length > limits.returnedEntries) {
      omitted = true;
      entries.length = limits.returnedEntries;
    }
    const { output, shown } = directoryOutput(entries, omitted || !reachedEnd, budget);
    // Node 的目录句柄不提供 stat；逐项核对将回送的名称确实能在原路径下解析。
    for (const { key: entryKey, kind } of shown) {
      signal?.throwIfAborted();
      const path = join(currentRoot.target, entryKey);
      const info = await lstat(path);
      signal?.throwIfAborted();
      if (!(kind === "directory" ? info.isDirectory() : info.isFile()) || await realpath(path) !== path) {
        throw new EvidenceError("目录项路径或类型无法验证");
      }
    }
    const after = await locate(currentRoot, key);
    if (!sameDirectory(before.info, after.info) || !sameAncestors(before.ancestors, after.ancestors)) {
      throw new EvidenceError("列目录期间路径或内容已变化");
    }
    return { output, shown, root: currentRoot, identity: after.info, hasProject: hasProject || !reachedEnd };
  }

  async function readFile(key: string, offset: unknown, limit: unknown): Promise<string> {
    if (!root || discovered.get(key)?.kind !== "file") throw new EvidenceError("只能读取已返回的文件");
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 1 || offset > limits.fileBytes + 1
      || typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > limits.fileLines) {
      throw new EvidenceError("需要有效的整数起始行和行数");
    }

    const currentRoot = root;
    const before = await locate(currentRoot, key);
    const { info } = before;
    if (!info.isFile() || info.nlink !== 1 || info.size > limits.fileBytes) {
      throw new EvidenceError("不是受支持的普通文件或文件超过大小上限");
    }
    if (fileBytes + info.size > limits.totalFileBytes) throw new EvidenceError("累计文件读取额度已用尽");
    // 先扣整份快照的读取额度；失败或中止不归还。
    fileBytes += info.size;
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
    if (nonText.test(text)) throw new EvidenceError("文件不是受支持的 UTF-8 文本");
    // 脱敏覆盖整份有界快照，避免在多行私钥中间起读时漏掉开头。
    const lines = scrub(text, Infinity).split("\n");
    if (lines.length !== text.split("\n").length) throw new EvidenceError("文件含多行敏感内容，未返回正文");
    if (offset > lines.length) throw new EvidenceError("起始行超出文件范围");
    return formatWithLines(lines.slice(offset - 1, offset - 1 + limit).join("\n"), offset);
  }

  /**
   * 只读工具上下文：spec 模式 + spec.bash=readonly 复用 bash 自带的只读命令门禁，
   * availableTools 限定为本会话工具面（沙箱内层调用同样受此约束），不注入任何写盘/确认回调。
   */
  const sharedContext = (): ToolContext => ({
    workspaceRoot, signal,
    mode: "spec",
    workflow: { ...BUILTIN_WORKFLOW, modes: { ...BUILTIN_WORKFLOW.modes, spec: { ...BUILTIN_WORKFLOW.modes.spec, bash: "readonly" } } },
    availableTools: toolNames,
    index: {} as ToolContext["index"],
    readSet: new Set<string>(),
    maxOutputChars: limits.resultBytes,
    bashMaxChars: limits.resultBytes,
  }) as ToolContext;

  /** glob/grep/bash/run_script 复用主 harness 执行入口；输出按本会话单条预算截断。 */
  async function runSharedTool(name: string, args: Record<string, unknown>): Promise<string> {
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    const count = (value: unknown, fallback: number) => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback);
    const ctx = sharedContext();
    if (name === "run_script") {
      const { toolRunScript } = await import("./harness/tools/run-script.ts");
      const result = await toolRunScript(ctx, text(args.code), {
        timeoutMs: count(args.timeout_ms, 120_000), intent: text(args.intent) || undefined,
      });
      return result.ok ? result.output : `run_script 失败：${result.output}`;
    }
    if (name === "bash") {
      const { toolBash } = await import("./harness/tools/bash.ts");
      const result = await toolBash(ctx, text(args.command));
      return result.ok ? result.output : `bash 被拒绝或失败：${result.output}\n请改用只读命令，或回退 list_dir/read_file。`;
    }
    if (name === "glob") {
      const { toolGlob } = await import("./harness/tools/glob.ts");
      const result = await toolGlob(ctx, text(args.pattern), text(args.file_path) || ".", count(args.max_results, 100));
      return result.ok ? result.output : `glob 失败：${result.output}`;
    }
    const { toolGrep } = await import("./harness/tools/grep.ts");
    const mode = args.output_mode === "files_with_matches" || args.output_mode === "count" ? args.output_mode : "content";
    const result = await toolGrep(ctx, text(args.pattern), text(args.file_path) || ".", count(args.max_results, 40), {
      outputMode: mode, glob: text(args.glob) || undefined, type: text(args.type) || undefined,
    });
    return result.ok ? result.output : `grep 失败：${result.output}`;
  }

  async function execute(name: string, rawArguments: string): Promise<DraftResult> {
    signal?.throwIfAborted();
    if (executing) throw new Error("草拟工具必须串行执行");
    executing = true;
    const budget = availableResultBytes();
    const scripted = scriptTools.has(name);
    const emit = (text: string, ok: boolean): DraftResult => {
      signal?.throwIfAborted();
      const output = clipResult(text, budget);
      resultBytes += Buffer.byteLength(output);
      return { ok, output };
    };
    try {
      if (budget < minResultBytes) return emit("草拟结果累计字节额度已用尽", false);
      if (!toolNames.has(name)) throw new EvidenceError("不支持此草拟工具");
      let args: Record<string, unknown>;
      try {
        const maxArgumentBytes = scripted ? limits.scriptArgumentBytes : limits.argumentBytes;
        if (typeof rawArguments !== "string" || Buffer.byteLength(rawArguments) > maxArgumentBytes) throw new Error();
        args = JSON.parse(rawArguments);
        if (!args || typeof args !== "object" || Array.isArray(args)
          || (!scripted && Object.keys(args).some((key) => key !== "path" && (name !== "read_file" || (key !== "offset" && key !== "limit"))))) {
          throw new Error();
        }
      } catch {
        throw new EvidenceError("草拟工具参数无效或超过上限");
      }
      if (scripted) {
        const output = await runSharedTool(name, args);
        const message = emit(output, true);
        for (const line of message.output.split("\n")) if (line.trim()) observed.push(line.trim());
        return message;
      }
      const key = draftPathKey(args.path, name === "list_dir");
      if (!key) throw new EvidenceError("需要安全有效的工作区相对路径");
      if (name === "read_file") return emit(await readFile(key, args.offset, args.limit), true);
      const result = await listDirectory(key, budget);
      const message = emit(result.output, true);
      for (const entry of result.shown) discovered.set(entry.key, entry);
      listed.set(key, { directory: key, identity: result.identity, facts: result.shown.map(({ label }) => label), hasProject: result.hasProject });
      if (key === ".") root = result.root;
      return message;
    } catch (error) {
      if (signal?.aborted) throw error;
      return emit(scrub(error instanceof EvidenceError ? error.message
        : scripted ? `工具执行失败：${error instanceof Error ? error.message : String(error)}` : "无法读取目录或文件", Infinity), false);
    } finally {
      executing = false;
    }
  }

  return {
    tools,
    execute,
    get rootListed() { return root !== undefined; },
    // 仅当累计结果字节额度不足以返回一条最小结果时提前结束，与工具调用次数无关。
    get exhausted() { return availableResultBytes() < minResultBytes; },
    getEvidence() {
      const workspace = listed.get(".");
      if (!root || !workspace) return;
      return { root, workspace, observed, children: [...listed.values()].filter(({ directory }) => directory !== ".") };
    },
  };
}
