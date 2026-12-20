import { appendFile, mkdir, readdir, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type {
  ChatMessage,
  ChatResponse,
  ToolDef,
} from "./types.js";
import type { ProtocolCodec, ProtocolEncodeInput } from "./protocol/types.js";
import { resolveApiFormat } from "./protocol/resolve.js";
import { getCodec } from "./protocol/registry.js";
import { createSseFramer } from "./protocol/sse.js";
import type { ThinkingConfig } from "./thinking.js";
import type { ModelRef } from "./model-ref.js";
import {
  isLlmDecodeError,
  isLlmTimeoutError,
  LlmDecodeError,
  LlmTimeoutError,
} from "./errors.js";

export {
  isLlmDecodeError,
  isLlmTimeoutError,
  LlmDecodeError,
  LlmTimeoutError,
} from "./errors.js";
export type { ChatMessage, ChatAttachment, ChatResponse, ToolCall, ToolDef } from "./types.js";
export type { ApiFormat, ListedModel, ModelListPage } from "./protocol/types.js";
export { API_FORMATS, isApiFormat } from "./protocol/types.js";
export { resolveApiFormat, isOfficialAnthropicHost } from "./protocol/resolve.js";
export { getCodec } from "./protocol/registry.js";
export type { ThinkingConfig, ThinkingEffort } from "./thinking.js";
export type { ModelRef } from "./model-ref.js";

// ── LLM 日志系统 ─────────────────────────────────────────────────────────────
// 所有 LLM 调用（chatCompletion / chatCompletionStream）都会将完整的
// system/user 消息和 LLM 返回内容写入当前日期的日志文件，方便排查问题。
// 日志存放在 `.owncoder/logs/` 目录下，文件按 YYYY-MM-DD.log 命名。
// 每次调用 initLlmLogger() 时自动清理超过 7 天的旧日志。

const LOG_DIR_NAME = "logs";
const MAX_LOG_AGE_DAYS = 3; // 只保留最近3天
const MAX_LOG_ENTRY_CHARS = 200_000;
const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024;

// ── 控制台输出和文件日志开关 ──
// 默认关闭，只有在开发模式（NODE_ENV=development）时才启用
// 生产环境（Electron 双击启动）不记录日志，避免占用硬盘空间
const isDevelopment = process.env.NODE_ENV === "development";

let consoleLogEnabled = isDevelopment;
let fileLogEnabled = isDevelopment;

/**
 * 强制开启/关闭控制台日志输出（用于测试或特定环境）
 */
export function setConsoleLogEnabled(enabled: boolean): void {
  consoleLogEnabled = enabled;
}

/**
 * 强制开启/关闭文件日志输出（用于测试或特定环境）
 */
export function setFileLogEnabled(enabled: boolean): void {
  fileLogEnabled = enabled;
}

let logDir: string | null = null;
let logInitialized = false;
let logSeq = 0;

// ── 日志目录映射：任务ID -> 日志目录 ──
// 用于支持多工作区场景，避免任务日志写入错误的工作区
const taskLogDirs = new Map<string, string>();

function todayLogFile(): string {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}.log`;
}

/**
 * Java-style timestamp: `YYYY-MM-DD HH:mm:ss.SSS`
 * 例如: `2026-09-02 11:32:52.533`
 */
function nowTimestamp(): string {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const hh = String(now.getHours()).padStart(2, "0");
  const mi = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const ms = String(now.getMilliseconds()).padStart(3, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}.${ms}`;
}

/** 短时间戳（仅含时分秒毫秒），用于行内紧凑字段 */
function shortTimestamp(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mi = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const ms = String(now.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mi}:${ss}.${ms}`;
}

/**
 * 格式化单条日志行（Java/MyBatis 风格）：
 *   `YYYY-MM-DD HH:MM:SS.SSS [<category>] <LEVEL> <logger> - <message>`
 *
 * 多行 message 会保留换行：首行带前缀，后续行用同样的宽度对齐到 message 起始位置。
 * 续行只缩进到 message 列，不重复时间戳/分类/级别/logger — 这样可读性更好，
 * 也避免续行的 ts 误导（每条日志只有一个真实发生时刻）。
 * 这样每条日志都能 grep 出上下文（按 category / level / logger）。
 */
function formatLogLine(
  category: string,
  level: "INFO" | "DEBUG" | "WARN" | "ERROR",
  logger: string,
  message: string,
): string {
  const ts = nowTimestamp();
  const prefix = `${ts} [${category}] ${level.padEnd(5)} ${logger} -`;
  // message 从 prefix + 1 字符（分隔空格）开始；续行需对齐到此位置
  const indent = " ".repeat(prefix.length + 1);
  const lines = message.split("\n");
  return lines
    .map((line, i) => (i === 0 ? `${prefix} ${line}` : `${indent}${line}`))
    .join("\n");
}

/**
 * 旧短时间戳保留别名（writeLlmLog 内部字段仍可使用）
 */
function timestampStr(): string {
  return shortTimestamp();
}

async function cleanOldLogs(): Promise<void> {
  if (!logDir) return;
  try {
    const files = await readdir(logDir);
    const cutoff = Date.now() - MAX_LOG_AGE_DAYS * 24 * 60 * 60 * 1000;
    for (const file of files) {
      if (!file.endsWith(".log")) continue;
      const datePart = file.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) continue;
      try {
        const filePath = join(logDir, file);
        const st = await stat(filePath);
        if (st.mtimeMs < cutoff) {
          await unlink(filePath);
        }
      } catch { /* 单个文件失败不影响其他 */ }
    }
  } catch { /* 目录不存在则跳过 */ }
}

function safeStringify(obj: unknown): string {
  try {
    const seen = new WeakSet();
    return JSON.stringify(obj, (_key, value) => {
      if (typeof value === "object" && value !== null) {
        if (seen.has(value)) return "[Circular]";
        seen.add(value);
      }
      return value;
    }, 2);
  } catch {
    return String(obj);
  }
}

/**
 * 初始化日志系统。调用方应在确定工作区根目录后调用一次。
 * 会创建 `.owncoder/logs/` 目录并清理 7 天前的旧日志。
 */
export function initLlmLogger(workspaceRoot: string): void {
  const dir = join(workspaceRoot, ".owncoder", LOG_DIR_NAME);
  logDir = dir;
  if (!logInitialized) {
    logInitialized = true;
    mkdir(dir, { recursive: true })
      .then(() => cleanOldLogs())
      .catch((e) => console.warn(`[llm log] 初始化日志目录失败: ${(e as Error).message}`));
  }
}

/**
 * 为指定任务注册日志目录。用于多工作区场景，确保任务日志写入正确的工作区。
 * 
 * @param taskId 任务标识符（通常是会话ID或任务ID）
 * @param workspaceRoot 工作区根目录
 */
export function registerTaskLogDir(taskId: string, workspaceRoot: string): void {
  const dir = join(workspaceRoot, ".owncoder", LOG_DIR_NAME);
  taskLogDirs.set(taskId, dir);
  // 确保目录存在
  mkdir(dir, { recursive: true }).catch((e) => 
    console.warn(`[llm log] 创建任务日志目录失败 (${taskId}): ${(e as Error).message}`)
  );
}

/**
 * 注销任务日志目录。任务完成后清理映射关系。
 * 
 * @param taskId 任务标识符
 */
export function unregisterTaskLogDir(taskId: string): void {
  taskLogDirs.delete(taskId);
}

/**
 * 获取当前日志目录（供测试或外部查询使用）
 */
export function getLlmLogDir(): string | null {
  return logDir;
}

/**
 * 写入 LLM 请求日志（请求阶段）
 */
async function writeLlmRequestLog(entry: {
  seq: number;
  purpose: string;
  model: { baseUrl: string; model: string };
  messages: ChatMessage[];
  streaming: boolean;
  taskId?: string;
}): Promise<void> {
  if (!fileLogEnabled) return;
  
  const targetLogDir = entry.taskId ? taskLogDirs.get(entry.taskId) : undefined;
  const effectiveLogDir = targetLogDir ?? logDir;
  if (!effectiveLogDir) return;

  const category = entry.purpose;
  const purposeLabel = purposeDisplayName(entry.purpose);
  const mode = entry.streaming ? "stream" : "sync";
  const ts = nowTimestamp();
  const filePath = join(effectiveLogDir, todayLogFile());
  const indent = " ".repeat(`${ts} [${category}] `.length);

  const out: string[] = [];
  
  // Header
  out.push(
    `${ts} [${category}] ${purposeLabel}LLM 请求 #${entry.seq} 开始 (${entry.model.model}, ${mode})`,
  );

  // Request
  out.push(`${indent}─── 请求 ───`);
  for (const msg of entry.messages) {
    const roleTag = msg.role.toUpperCase().padEnd(8);
    const content = msg.content ?? "(empty)";
    out.push(`${indent}[${roleTag}]`);
    for (const line of content.split("\n")) {
      out.push(`${indent}  ${line}`);
    }
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      out.push(`${indent}  tool_calls: ${safeStringify(msg.tool_calls)}`);
    }
    if (msg.tool_call_id) {
      out.push(`${indent}  tool_call_id: ${msg.tool_call_id}`);
    }
    if (msg.name) {
      out.push(`${indent}  name: ${msg.name}`);
    }
  }
  out.push(""); // 空行

  const text = out.join("\n");
  try {
    await appendLogEntry(filePath, text);
  } catch {
    // 日志写入失败不阻塞主流程
  }

  // 控制台简明输出
  if (consoleLogEnabled) {
    console.log(`[${category}] #${entry.seq} 开始 | ${entry.model.model} | msgs=${entry.messages.length}`);
  }
}

/**
 * 写入 LLM 响应日志（响应阶段）
 */
async function writeLlmResponseLog(entry: {
  seq: number;
  purpose: string;
  model: { baseUrl: string; model: string };
  response: unknown;
  durationMs: number;
  error?: string;
  taskId?: string;
  /** 原始 HTTP 响应文本（JSON 解析前），用于排查解析失败等问题 */
  rawResponse?: string;
}): Promise<void> {
  if (!fileLogEnabled) return;
  
  const targetLogDir = entry.taskId ? taskLogDirs.get(entry.taskId) : undefined;
  const effectiveLogDir = targetLogDir ?? logDir;
  if (!effectiveLogDir) return;

  const category = entry.purpose;
  const purposeLabel = purposeDisplayName(entry.purpose);
  const ts = nowTimestamp();
  const filePath = join(effectiveLogDir, todayLogFile());
  const indent = " ".repeat(`${ts} [${category}] `.length);

  const out: string[] = [];

  // Footer + Response 合并
  const footerStatus = entry.error ? "失败" : "完成";
  out.push(
    `${ts} [${category}] ${purposeLabel}LLM 请求 #${entry.seq} ${footerStatus} (耗时 ${entry.durationMs}ms)`,
  );

  // 先记录原始返回（JSON 解析前），再记录解码后的内容
  if (entry.rawResponse) {
    out.push(`${indent}─── 原始返回 ───`);
    const rawPreview = entry.rawResponse.length > MAX_LOG_ENTRY_CHARS
      ? entry.rawResponse.slice(0, MAX_LOG_ENTRY_CHARS) + `\n${indent}[... 截断: 超出 ${MAX_LOG_ENTRY_CHARS} 字符限制 ...]`
      : entry.rawResponse;
    for (const line of rawPreview.split("\n")) {
      out.push(`${indent}  ${line}`);
    }
  }

  if (entry.error) {
    out.push(`${indent}ERROR: ${entry.error}`);
  } else {
    const resp = entry.response as
      | { choices?: Array<{ message?: { content?: string | null; tool_calls?: unknown }; finish_reason?: string | null }> }
      | null
      | undefined;
    const msg = resp?.choices?.[0]?.message;
    const content = (msg?.content ?? "") as string;
    const toolCalls = msg?.tool_calls;
    const hasContent = !!content;
    const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
    
    if (hasContent) {
      out.push(`${indent}[ASSISTANT]`);
      for (const line of content.split("\n")) {
        out.push(`${indent}  ${line}`);
      }
    }
    if (hasToolCalls) {
      out.push(`${indent}tool_calls: ${safeStringify(toolCalls)}`);
    }
  }
  
  out.push(""); // 空行

  const text = out.join("\n");
  const finalText =
    text.length > MAX_LOG_ENTRY_CHARS
      ? text.slice(0, MAX_LOG_ENTRY_CHARS) +
        `\n${indent}[... 日志条目截断: 超出 ${MAX_LOG_ENTRY_CHARS} 字符限制 ...]`
      : text;

  try {
    await appendLogEntry(filePath, finalText);
  } catch {
    // 日志写入失败不阻塞主流程
  }

  // 控制台简明输出
  if (consoleLogEnabled) {
    const status = entry.error ? "❌ ERROR" : "✓ OK";
    const summary = `[${category}] #${entry.seq} ${status} | ${entry.model.model} ${entry.durationMs}ms`;
    if (entry.error) console.error(summary + ` | ${entry.error}`);
    else console.log(summary);
  }
}

/**
 * 写入一条 LLM 调用日志（兼容旧接口，内部拆分为请求+响应）
 *
 * @deprecated 建议使用 writeLlmRequestLog 和 writeLlmResponseLog 分离记录
 */
async function writeLlmLog(entry: {
  seq: number;
  timestamp: string;
  purpose: string;
  model: { baseUrl: string; model: string };
  messages: ChatMessage[];
  tools?: ToolDef[];
  temperature?: number;
  maxTokens?: number;
  response: unknown;
  streaming: boolean;
  durationMs: number;
  error?: string;
  taskId?: string;
  /** 原始 HTTP 响应文本（JSON 解析前） */
  rawResponse?: string;
}): Promise<void> {
  // 向后兼容：先写请求，再写响应
  await writeLlmRequestLog({
    seq: entry.seq,
    purpose: entry.purpose,
    model: entry.model,
    messages: entry.messages,
    streaming: entry.streaming,
    taskId: entry.taskId,
  });

  await writeLlmResponseLog({
    seq: entry.seq,
    purpose: entry.purpose,
    model: entry.model,
    response: entry.response,
    durationMs: entry.durationMs,
    error: entry.error,
    taskId: entry.taskId,
    rawResponse: entry.rawResponse,
  });
}

/** 把 purpose key 转成中文显示名，用于日志首行。
 *  支持 `react_loop#execute_tools#3` 这种复合 key → 取首段查表。 */
function purposeDisplayName(purpose: string): string {
  const known: Record<string, string> = {
    react_loop: "ReAct循环",
    task_decompose: "任务分解",
    history_compact: "历史摘要",
    history_filter: "历史过滤",
    verify_report: "验证报告",
    plain_completion: "普通完成",
    reflection: "步骤反思",
    fallback: "流式回退",
  };
  const head = purpose.split("#")[0] ?? purpose;
  return known[head] ?? known[purpose] ?? purpose;
}

/**
 * 通用事件日志 API。用于记录非 LLM 调用的运行时异常/中断事件
 * （如 ReAct 循环 force-stop、stuck detection、stage handler 抛错、
 * 工具执行失败、用户中止、retry 等），方便排查问题。
 *
 * 与 LLM 调用日志共用同一个日志文件，按时间顺序追加。
 * 写入是异步 fire-and-forget，失败不阻塞主流程。
 */
export function writeEventLog(event: {
  /** 事件分类：react_loop / stage_error / tool_error / abort / retry / other */
  category:
    | "react_loop"
    | "stage_error"
    | "tool_error"
    | "abort"
    | "retry"
    | "verify"
    | "task_decompose"
    | "checkpoint"
    | "turn_separator"  // 新增：轮次分隔符
    | "other";
  /** 覆盖分类的默认日志级别 */
  level?: "INFO" | "WARN" | "ERROR";
  /** 简短描述 */
  message: string;
  /** 可选的结构化细节，会被安全序列化为 JSON */
  details?: unknown;
}): void {
  if (!fileLogEnabled && !consoleLogEnabled) return;

  // ── 特殊处理：轮次分隔符 ──
  if (event.category === "turn_separator") {
    if (fileLogEnabled && logDir) {
      const filePath = join(logDir, todayLogFile());
      const separator = "\n" + "=".repeat(80) + "\n" + 
                       `  ${event.message}` + "\n" + 
                       "=".repeat(80) + "\n\n";
      appendLogEntry(filePath, separator).catch(() => {});
    }
    if (consoleLogEnabled) {
      console.log("\n" + "=".repeat(60));
      console.log(`  ${event.message}`);
      console.log("=".repeat(60) + "\n");
    }
    return;
  }

  // ── 分类 → 日志级别 ──
  const isError =
    event.category === "stage_error" ||
    event.category === "tool_error" ||
    event.category === "react_loop";
  const level = event.level ?? (isError
    ? event.category === "react_loop"
      ? "WARN"
      : "ERROR"
    : "INFO");
  const isErrorLevel = level !== "INFO";
  const logger = "event";

  // ── 控制台简明输出 ──
  if (consoleLogEnabled) {
    const prefix = isErrorLevel ? "❌" : "ℹ️";
    const line = `${prefix} [${event.category}] ${event.message}`;
    if (isErrorLevel) console.error(line);
    else console.log(line);
  }

  // ── 文件完整记录（Java/MyBatis 风格） ──
  if (fileLogEnabled && logDir) {
    const filePath = join(logDir, todayLogFile());
    const lines: string[] = [];

    lines.push(formatLogLine(event.category, level, logger, event.message));
    if (event.details !== undefined) {
      const detailStr = safeStringify(event.details);
      for (const dl of detailStr.split("\n")) {
        lines.push(formatLogLine(event.category, "DEBUG", logger, `  ${dl}`));
      }
    }
    lines.push(""); // 空行分隔

    // fire-and-forget；失败不阻塞主流程
    appendLogEntry(filePath, lines.join("\n")).catch(() => {});
  }
}

/**
 * 写入互斥锁：防止并发写入时多个调用同时触发旋转，各自生成重复的备份文件。
 * 使用 Promise 链实现轻量级排队，无需外部依赖。
 */
let _logMutex: Promise<void> = Promise.resolve();

async function withLogMutex<T>(fn: () => Promise<T>): Promise<T> {
  const prev = _logMutex;
  let release!: () => void;
  _logMutex = new Promise<void>(r => { release = r; });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * 查找下一个可用的备份编号，返回 `日期~NN.log` 路径。
 * 例如：2026-09-14.log → 2026-09-14~01.log → 2026-09-14~02.log …
 */
async function findNextBackupPath(filePath: string): Promise<string> {
  const dir = dirname(filePath);
  const base = basename(filePath, ".log");
  let num = 1;
  while (num < 1000) {
    const backupPath = join(dir, `${base}~${String(num).padStart(2, "0")}.log`);
    try {
      await stat(backupPath);
      num++;
    } catch {
      return backupPath;
    }
  }
  // 极端兜底：理论上不会到999个备份
  return join(dir, `${base}~${Date.now()}.log`);
}

/**
 * 追加一条日志到当天文件。超过单文件上限时，将当前文件重命名为 `日期~NN.log`，
 * 然后继续写入（空的）日期.log。每条日志通过一次 appendFile 提交。
 */
async function appendLogEntry(filePath: string, text: string): Promise<void> {
  const entry =
    Buffer.byteLength(text, "utf8") > MAX_LOG_FILE_BYTES
      ? Buffer.from(text, "utf8").subarray(0, MAX_LOG_FILE_BYTES)
      : text;

  await withLogMutex(async () => {
    // 检查当前文件大小，超限则旋转
    try {
      const currentSize = (await stat(filePath)).size;
      if (currentSize + Buffer.byteLength(entry, "utf8") > MAX_LOG_FILE_BYTES) {
        const backupPath = await findNextBackupPath(filePath);
        await rename(filePath, backupPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // 文件不存在，首次写入，无需旋转
    }

    await appendFile(filePath, entry, "utf8");
  });
}

export function isLikelyLocalLlm(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

/** Valid env var names: OPENAI_API_KEY, AGNES_API_KEY */
function looksLikeEnvVarName(name: string): boolean {
  return /^[A-Z][A-Z0-9_]*$/.test(name.trim());
}

/** Heuristic: user pasted a token into the env-var field by mistake. */
function looksLikeApiKey(value: string): boolean {
  const v = value.trim();
  if (!v || looksLikeEnvVarName(v)) return false;
  return v.startsWith("sk-") || v.startsWith("Bearer ") || v.length >= 24;
}

export function resolveApiKey(ref: ModelRef, storedKey?: string | null): string | undefined {
  const refKey = ref.apiKey?.trim();
  if (refKey) return refKey;

  const inline = storedKey?.trim();
  if (inline) return inline;

  const envField = ref.apiKeyEnv?.trim();
  if (envField) {
    if (looksLikeEnvVarName(envField)) {
      const fromEnv = process.env[envField];
      if (fromEnv?.trim()) return fromEnv.trim();
    } else if (looksLikeApiKey(envField)) {
      return envField;
    }
  }

  for (const k of ["AGNES_API_KEY", "OPENAI_API_KEY", "AICODER_API_KEY", "LLM_API_KEY"]) {
    const v = process.env[k];
    if (v?.trim()) return v.trim();
  }
  return undefined;
}

export function assertLlmAuth(ref: ModelRef, storedKey?: string | null): void {
  if (isLikelyLocalLlm(ref.baseUrl)) return;
  if (resolveApiKey(ref, storedKey)) return;
  throw new Error(
    "未配置 LLM API Key。请在「设置 → 模型」最上方的「API Key」框粘贴 Token 并点保存；「环境变量名」只填 AGNES_API_KEY 这类名称，不要粘贴 sk- 开头的密钥。",
  );
}

function httpError(ref: ModelRef, status: number, text: string, apiKey?: string | null): Error {
  if (status === 401 && !resolveApiKey(ref, apiKey)) {
    return new Error(
      "LLM 认证失败（401）：未提供 API Key。请在「设置 → 模型」填写 Key，或设置 AGNES_API_KEY / OPENAI_API_KEY 环境变量。",
    );
  }
  // 完整保留响应体：网关 400/422 的 InvalidParameter 错误 JSON 通常只有
  // 几百字节，截断会把关键的非法参数名切掉，导致无法定位根因。
  if (status === 413) {
    return new Error(
      `LLM HTTP 413: 请求体超过服务端上限（16MB）。会话历史累积过长，` +
        `请压缩历史（/compact）或开启新会话后重试。原始响应：${text}`,
    );
  }
  return new Error(`LLM HTTP ${status}: ${text}`);
}

const LLM_ERROR_LOG_FILE = "llm-error.log";

/**
 * 请求体超过模型上下文上限（网关返回 400 context_length_exceeded）。
 * 这类错误是确定性失败，重试多少次结果都一样，需要单独记录以便定位是哪个调用点
 * 把 prompt 撑爆的。兼容不同网关的错误码/消息写法。
 */
export function isContextLengthExceededError(status: number, text: string): boolean {
  if (status !== 400 && status !== 413) return false;
  return (
    text.includes("context_length_exceeded") ||
    text.includes("context window") ||
    text.includes("Prompt exceeds max length") ||
    text.includes("prompt is too long") ||
    text.includes("maximum context length") ||
    text.includes("too many tokens")
  );
}

/** prompt 估算长度：字符数 / 估算 token 数（按 4 字符≈1 token 粗估），以及各角色消息数 */
function estimatePromptSize(messages: ChatMessage[]): {
  chars: number;
  estTokens: number;
  messageCount: number;
  perRole: Record<string, { count: number; chars: number }>;
} {
  let chars = 0;
  const perRole: Record<string, { count: number; chars: number }> = {};
  for (const msg of messages) {
    let msgChars = 0;
    if (typeof msg.content === "string") {
      msgChars = msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content as unknown[]) {
        if (typeof part === "string") msgChars += part.length;
        else if (part && typeof part === "object" && "text" in part) {
          const t = (part as { text?: unknown }).text;
          if (typeof t === "string") msgChars += t.length;
        }
      }
    }
    chars += msgChars;
    const role = msg.role ?? "unknown";
    const bucket = (perRole[role] ??= { count: 0, chars: 0 });
    bucket.count++;
    bucket.chars += msgChars;
  }
  return { chars, estTokens: Math.ceil(chars / 4), messageCount: messages.length, perRole };
}

/** 从响应体中提取网关错误码（兼容 OpenAI / Anthropic 两种 JSON 结构） */
function extractErrorCode(text: string): string {
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: string; type?: string };
      code?: string;
      type?: string;
    };
    return parsed.error?.code ?? parsed.error?.type ?? parsed.code ?? parsed.type ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * 把 context_length_exceeded 写入独立 error 日志文件（`<日志目录>/llm-error.log`），
 * 不混入普通日志，也不受 fileLogEnabled（仅开发环境）限制——这类错误在生产环境才最需要定位。
 * 文件名不以日期开头，因此不会被 cleanOldLogs 的 3 天清理删除。
 */
async function writeContextLengthErrorLog(entry: {
  status: number;
  text: string;
  purpose: string;
  taskId?: string;
  model: { baseUrl: string; model: string };
  messages: ChatMessage[];
  streaming: boolean;
  attempt: number;
  maxRetries: number;
}): Promise<void> {
  const targetLogDir = entry.taskId ? taskLogDirs.get(entry.taskId) : undefined;
  const dir = targetLogDir ?? logDir;
  if (!dir) return;

  const size = estimatePromptSize(entry.messages);
  const lines = [
    formatLogLine("llm", "ERROR", "ContextLengthExceeded", "LLM 请求超出模型上下文上限"),
    `  status        : ${entry.status}`,
    `  error_code    : ${extractErrorCode(entry.text)}`,
    `  error_message : ${entry.text.length > 500 ? entry.text.slice(0, 500) + "…(truncated)" : entry.text}`,
    `  purpose       : ${entry.purpose}`,
    `  taskId        : ${entry.taskId ?? "(none)"}`,
    `  model         : ${entry.model.model}`,
    `  baseUrl       : ${entry.model.baseUrl}`,
    `  streaming     : ${entry.streaming}`,
    `  attempt       : ${entry.attempt}/${entry.maxRetries}`,
    `  prompt_chars  : ${size.chars}`,
    `  prompt_tokens : ~${size.estTokens} (估算: chars/4)`,
    `  messages      : ${size.messageCount} (${Object.entries(size.perRole)
      .map(([role, s]) => `${role}=${s.count}/${s.chars}chars`)
      .join(", ")})`,
    "",
  ];
  try {
    await mkdir(dir, { recursive: true });
    await appendLogEntry(join(dir, LLM_ERROR_LOG_FILE), lines.join("\n"));
  } catch (e) {
    console.warn(`[llm log] 写入 ${LLM_ERROR_LOG_FILE} 失败: ${(e as Error).message}`);
  }
}

/** 常见网关请求体上限为 16MB（16777216 字节）。发送前预检并预留余量，
 * 避免把超过上限的整包上传后才收到 HTTP 413。 */
const MAX_REQUEST_BODY_BYTES = 15 * 1024 * 1024;

function recordContextLengthError(
  status: number,
  text: string,
  entry: Omit<Parameters<typeof writeContextLengthErrorLog>[0], "status" | "text">,
): Promise<void> {
  if (!isContextLengthExceededError(status, text)) return Promise.resolve();
  return writeContextLengthErrorLog({ status, text, ...entry });
}

/** 请求体大小预检：超限时在发起 fetch 前直接抛错（含 HTTP 413 字样，
 * 使上层重试逻辑按不可重试状态处理，不再无谓重发同一超大请求体）。 */
function assertRequestBodySize(payload: string): void {
  const bytes = new TextEncoder().encode(payload).length;
  if (bytes > MAX_REQUEST_BODY_BYTES) {
    throw new Error(
      `LLM HTTP 413（发送前预检）: 请求体 ${(bytes / (1024 * 1024)).toFixed(1)}MB ` +
        `超过服务端 16MB 上限。会话历史累积过长，请压缩历史（/compact）或开启新会话后重试。`,
    );
  }
}

/**
 * 判断 HTTP 状态码和响应文本是否应该重试
 * 对于临时性错误（5xx）、某些 4xx 错误以及特定错误消息，允许重试
 */
function isRetryableStatus(status: number, text?: string): boolean {
  // 5xx 服务器错误通常是临时的，应该重试
  if (status >= 500) return true;
  // 400 Bad Request 可能是临时问题，尝试重试
  if (status === 400) return true;
  // 408 Request Timeout 应该重试
  if (status === 408) return true;
  // 429 Too Many Requests 应该重试（带延迟）
  if (status === 429) return true;
  // Upstream access forbidden 错误应该重试
  if (text && text.includes('Upstream access forbidden')) return true;
  // LLM 拒绝回复（如内容审核触发）应该重试
  if (text && text.includes("I can't discuss that")) return true;
  // 其他 4xx 客户端错误（如 401, 403, 404）不应该重试
  return false;
}

/**
 * 延迟指定毫秒数
 */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason ?? new DOMException("The operation was aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 流式不活跃超时（2 分钟）：字节/事件停止到达多久后判定连接死亡。 */
const LLM_TIMEOUT_MS = 120_000;
/**
 * 非流式默认总超时（5 分钟）。非流式没有中间进度可重置计时器，
 * 网关侧计算慢（任务分解实测可达 118s）需要更长的总预算。
 */
const LLM_NONSTREAM_TIMEOUT_MS = 300_000;


/** 每次尝试独立持有 signal；响应头和字节到达只续期，不替换 fetch 的 signal。 */
function combinedSignal(userSignal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopTimeout = () => clearTimeout(timer);
  const resetTimeout = () => {
    stopTimeout();
    if (!controller.signal.aborted) {
      timer = setTimeout(() => controller.abort(new LlmTimeoutError(timeoutMs)), timeoutMs);
    }
  };
  const onAbort = () => {
    stopTimeout();
    controller.abort(userSignal?.reason);
  };
  if (userSignal?.aborted) onAbort();
  else userSignal?.addEventListener("abort", onAbort, { once: true });
  resetTimeout();

  return {
    signal: controller.signal,
    resetTimeout,
    stopTimeout,
    cancel: () => {
      stopTimeout();
      userSignal?.removeEventListener("abort", onAbort);
    },
  };
}

export interface ChatCompletionOpts {
  tools?: ToolDef[];
  temperature?: number;
  signal?: AbortSignal;
  apiKey?: string | null;
  maxTokens?: number;
  /** 思考配置。不传则使用模型默认行为 */
  thinking?: ThinkingConfig;
  timeout?: number;
  /** 失败重试次数上限（不含首次尝试）。不传默认 3；有总时限预算的调用方可调低，避免重试吃光预算。 */
  maxRetries?: number;
  /** 调用目的标签 (例如 "task_decompose" / "react_loop")，写入日志便于排查 */
  purpose?: string;
  /** 任务ID，用于多工作区场景确保日志写入正确的工作区 */
  taskId?: string;
  /** 流式思考增量回调。非流式调用时仍可注册，用于将思考过程
   *  增量发到前端，让用户看到渐进反馈。 */
  onThinkingDelta?: (text: string) => void;
  /** 失败重试前的通知回调。attempt 为即将开始的第几次重试（从 1 起），
   *  delayMs 为本次重试前的等待毫秒数，reason 为触发原因（timeout/http/network）。
   *  用于把「N 秒后重试」透传到界面，避免重试期间一直静默显示为运行中。 */
  onRetry?: (info: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    reason: string;
  }) => void;
}

export interface ChatCompletionStreamOpts extends ChatCompletionOpts {
  onDelta?: (text: string) => void;
  onThinkingDelta?: (text: string) => void;
}

function resolveCodec(ref: ModelRef): ProtocolCodec {
  return getCodec(resolveApiFormat(ref));
}

const TASK_OPEN_TAG = "<core-task>";
const TASK_CLOSE_TAG = "</core-task>";
/**
 * 告诉模型：<core-task> 包裹的是本次请求的核心内容。
 * 优先放在最后一条 system 消息的包裹之后；没有 system 消息时退回到最后一条 user 消息末尾。
 */
const CORE_TASK_INSTRUCTION_TITLE =
  "Core task: the content inside every <core-task> block in this request is the core of the request.";
const CORE_TASK_INSTRUCTION = [
  CORE_TASK_INSTRUCTION_TITLE,
  "Put your full effort into completing the task described there.",
  "Generic persona, style, or workflow rules that are not required by that task do not apply to it.",
  "Respond with the content and format the task itself asks for; add nothing else.",
].join("\n");

function isTaskWrapped(text: string): boolean {
  return text.trimStart().startsWith(TASK_OPEN_TAG);
}

function wrapWithTask(text: string): string {
  return isTaskWrapped(text) ? text : `${TASK_OPEN_TAG}\n${text}\n${TASK_CLOSE_TAG}`;
}

/**
 * 用 <core-task> 标签把己方的 system 与 user 消息内容统一包裹，并在其中一条消息末尾追加一次核心任务说明。
 * 不修改 assistant/tool 消息；已包裹且已带说明的消息原样保留（幂等）。
 */
function wrapOutgoingMessages(messages: ChatMessage[]): ChatMessage[] {
  let lastSystemIndex = -1;
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i].role;
    if (role === "system" && lastSystemIndex < 0) lastSystemIndex = i;
    if (role === "user" && lastUserIndex < 0) lastUserIndex = i;
  }
  const instructionIndex = lastSystemIndex >= 0 ? lastSystemIndex : lastUserIndex;
  return messages.map((message, index) => {
    if (message.role !== "system" && message.role !== "user") return message;
    const original = message.content ?? "";
    const text = wrapWithTask(original);
    const appendInstruction =
      index === instructionIndex && !text.includes(CORE_TASK_INSTRUCTION_TITLE);
    if (text === original && !appendInstruction) return message;
    return {
      ...message,
      content: appendInstruction ? `${text}\n\n${CORE_TASK_INSTRUCTION}` : text,
    };
  });
}

function encodeInput(
  ref: ModelRef,
  messages: ChatMessage[],
  opts: ChatCompletionOpts | undefined,
  stream: boolean,
): ProtocolEncodeInput {
  return {
    model: ref.model,
    messages: wrapOutgoingMessages(messages),
    tools: opts?.tools,
    temperature: opts?.temperature,
    maxTokens: opts?.maxTokens,
    stream,
    thinking: opts?.thinking,
  };
}

export interface ChatCompletionRequestPreview {
  payload: string;
  bytes: number;
  maxBytes: number;
}

export async function previewChatCompletionStreamRequest(
  ref: ModelRef,
  messages: ChatMessage[],
  opts?: ChatCompletionStreamOpts,
): Promise<ChatCompletionRequestPreview> {
  const codec = resolveCodec(ref);
  const body = await codec.encodeRequest(encodeInput(ref, messages, opts, true));
  const payload = JSON.stringify(body);
  const bytes = new TextEncoder().encode(payload).length;
  return { payload, bytes, maxBytes: MAX_REQUEST_BODY_BYTES };
}

function findImageUrls(value: unknown): string[] {
  const urls: string[] = [];
  const visit = (item: unknown): void => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    const record = item as Record<string, unknown>;
    if (record.type === "image_url" && record.image_url && typeof record.image_url === "object") {
      const url = (record.image_url as Record<string, unknown>).url;
      if (typeof url === "string" && url) urls.push(url);
    }
    Object.values(record).forEach(visit);
  };
  visit(value);
  return [...new Set(urls)];
}

function requestHeaders(
  codec: ProtocolCodec,
  apiKey: string | undefined,
  stream: boolean,
): Record<string, string> {
  const headers = codec.buildHeaders(apiKey);
  if (stream) headers.Accept = "text/event-stream";
  return headers;
}

function logModel(ref: ModelRef) {
  return { baseUrl: ref.baseUrl, model: ref.model };
}

function writeCallLog(entry: {
  seq: number;
  timestamp: string;
  purpose: string;
  model: { baseUrl: string; model: string };
  messages: ChatMessage[];
  tools?: ToolDef[];
  temperature?: number;
  maxTokens?: number;
  response: unknown;
  streaming: boolean;
  durationMs: number;
  error?: string;
  taskId?: string;
  /** 原始 HTTP 响应文本（JSON 解析前） */
  rawResponse?: string;
}): void {
  writeLlmLog(entry).catch(() => {});
}

export async function chatCompletion(
  ref: ModelRef,
  messages: ChatMessage[],
  opts?: ChatCompletionOpts,
): Promise<ChatResponse> {
  const codec = resolveCodec(ref);
  const url = codec.buildUrl(ref.baseUrl, ref.model);
  const body = await codec.encodeRequest(encodeInput(ref, messages, opts, false));
  const requestImageUrls = findImageUrls(body);
  console.log(`[llm] final request image URLs: hasImageUrl=${requestImageUrls.length > 0} count=${requestImageUrls.length}`, requestImageUrls);
  const apiKey = resolveApiKey(ref, opts?.apiKey);

  const startTime = Date.now();
  const seq = ++logSeq;
  const maxRetries = opts?.maxRetries ?? 3;
  let lastError: Error | null = null;

  // 请求体在各次重试间不变：超限是确定性失败，发送前一次性预检，
  // 不进入退避重试（避免同一超大请求体被无谓重发）。
  const payload = JSON.stringify(body);
  assertRequestBodySize(payload);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const cs = combinedSignal(opts?.signal, opts?.timeout ?? LLM_NONSTREAM_TIMEOUT_MS);
    try {
      try {
        cs.signal.throwIfAborted();
        const res = await fetchLlm(url, {
          method: "POST",
          headers: requestHeaders(codec, apiKey, false),
          body: payload,
          signal: cs.signal,
        });
        cs.signal.throwIfAborted();
        // 响应头已到达：网关存活，重置不活跃计时器，给足读取响应体的时间
        cs.resetTimeout();

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          cs.signal.throwIfAborted();
          cs.stopTimeout();
          const err = httpError(ref, res.status, text, opts?.apiKey);
          void recordContextLengthError(res.status, text, {
            purpose: opts?.purpose ?? "unknown",
            taskId: opts?.taskId,
            model: logModel(ref),
            messages,
            streaming: false,
            attempt,
            maxRetries,
          });

          // 如果是可重试的错误且还有重试机会，则延迟后重试
          if (isRetryableStatus(res.status, text) && attempt < maxRetries) {
            const retryDelay = (attempt + 1) * 3000; // 第1次3秒，第2次6秒，第3次9秒
            console.log(`[llm] HTTP ${res.status} error, retrying in ${Math.round(retryDelay)}ms (attempt ${attempt + 1}/${maxRetries})...`);
            opts?.onRetry?.({
              attempt: attempt + 1,
              maxRetries,
              delayMs: retryDelay,
              reason: `http_${res.status}`,
            });
            await delay(retryDelay, opts?.signal);
            lastError = err;
            continue; // 重试
          }
          
          // 否则直接抛出错误
          writeCallLog({
            seq,
            timestamp: timestampStr(),
            purpose: opts?.purpose ?? "unknown",
            model: logModel(ref),
            messages,
            tools: opts?.tools,
            temperature: opts?.temperature,
            maxTokens: opts?.maxTokens,
            response: null,
            streaming: false,
            durationMs: Date.now() - startTime,
            error: err.message,
            taskId: opts?.taskId,
          });
          throw err;
        }

        // 先获取原始返回文本，记录日志后再解析 JSON
        const rawText = await res.text();
        cs.signal.throwIfAborted();
        cs.stopTimeout();
        let json: unknown;
        try {
          json = JSON.parse(rawText);
        } catch (parseErr) {
          const err = new LlmDecodeError(
            parseErr instanceof Error ? parseErr.message : String(parseErr),
            { cause: parseErr },
          );
          writeCallLog({
            seq,
            timestamp: timestampStr(),
            purpose: opts?.purpose ?? "unknown",
            model: logModel(ref),
            messages,
            tools: opts?.tools,
            temperature: opts?.temperature,
            maxTokens: opts?.maxTokens,
            response: null,
            streaming: false,
            durationMs: Date.now() - startTime,
            error: `JSON parse error: ${err.message}`,
            taskId: opts?.taskId,
            rawResponse: rawText,
          });
          throw err;
        }

        let decoded: ChatResponse;
        try {
          decoded = codec.decodeResponse(json);
        } catch (e) {
          const err = new LlmDecodeError(
            e instanceof Error ? e.message : String(e),
            { cause: e },
          );
          writeCallLog({
            seq,
            timestamp: timestampStr(),
            purpose: opts?.purpose ?? "unknown",
            model: logModel(ref),
            messages,
            tools: opts?.tools,
            temperature: opts?.temperature,
            maxTokens: opts?.maxTokens,
            response: null,
            streaming: false,
            durationMs: Date.now() - startTime,
            error: err.message,
            taskId: opts?.taskId,
            rawResponse: rawText,
          });
          throw err;
        }

        // 非流式响应同样携带 reasoning_content（各协议解码器已提取到
        // message.reasoning_content）。注册了 onThinkingDelta 的调用方
        // （如任务分解）期望拿到思考过程——这里一次性发射完整思考文本，
        // 让前端至少能渲染思考块，而非长时间无任何输出。
        const reasoning = decoded.choices?.[0]?.message?.reasoning_content;
        if (opts?.onThinkingDelta && reasoning) {
          opts.onThinkingDelta(reasoning);
          cs.signal.throwIfAborted();
        }

        writeCallLog({
          seq,
          timestamp: timestampStr(),
          purpose: opts?.purpose ?? "unknown",
          model: logModel(ref),
          messages,
          tools: opts?.tools,
          temperature: opts?.temperature,
          maxTokens: opts?.maxTokens,
          response: decoded,
          streaming: false,
          durationMs: Date.now() - startTime,
          taskId: opts?.taskId,
          rawResponse: rawText,
        });

        return decoded;
      } catch (e) {
        cs.stopTimeout();
        // 用户取消不重试
        opts?.signal?.throwIfAborted();
        const err = e instanceof Error ? e : new Error(String(e));

        // 响应体解码失败：服务端内容决定，重试无意义，立即抛出
        if (isLlmDecodeError(err)) {
          throw err;
        }

        // 我方不活跃超时：视为临时故障，按指数退避重试。
        // cs.signal.aborted 兜底某些 Node 版本把 abort reason 包装成 AbortError 的情况。
        if (isLlmTimeoutError(err) || cs.signal.aborted) {
          if (attempt < maxRetries) {
            const retryDelay = (attempt + 1) * 3000; // 第1次3秒，第2次6秒，第3次9秒
            console.log(`[llm] LLM 请求超时，${Math.round(retryDelay)}ms 后重试 (attempt ${attempt + 1}/${maxRetries})...`);
            opts?.onRetry?.({
              attempt: attempt + 1,
              maxRetries,
              delayMs: retryDelay,
              reason: "timeout",
            });
            await delay(retryDelay, opts?.signal);
            lastError = err;
            continue;
          }
          writeCallLog({
            seq,
            timestamp: timestampStr(),
            purpose: opts?.purpose ?? "unknown",
            model: logModel(ref),
            messages,
            tools: opts?.tools,
            temperature: opts?.temperature,
            maxTokens: opts?.maxTokens,
            response: null,
            streaming: false,
            durationMs: Date.now() - startTime,
            error: err.message,
            taskId: opts?.taskId,
          });
          throw err;
        }

        // 其余网络错误：如果还有重试机会，延迟后重试
        if (attempt < maxRetries) {
          const retryDelay = (attempt + 1) * 3000; // 第1次3秒，第2次6秒，第3次9秒
          console.log(`[llm] Request error, retrying in ${Math.round(retryDelay)}ms (attempt ${attempt + 1}/${maxRetries})...`);
          opts?.onRetry?.({
            attempt: attempt + 1,
            maxRetries,
            delayMs: retryDelay,
            reason: "network",
          });
          await delay(retryDelay, opts?.signal);
          lastError = err;
          continue;
        }

        throw err;
      }
    } finally {
      cs.cancel();
    }
  }

  // 如果所有重试都失败了，抛出最后一个错误
  throw lastError ?? new Error("Request failed after all retries");
}

/**
 * Protocol-aware SSE streaming. Falls back to non-stream when the codec
 * reports the failure as a streaming incompatibility (OpenAI: 400/404/422
 * or a non-SSE body; Anthropic: only when the body clearly rejects stream).
 */
export async function chatCompletionStream(
  ref: ModelRef,
  messages: ChatMessage[],
  opts?: ChatCompletionStreamOpts,
): Promise<ChatResponse> {
  const codec = resolveCodec(ref);
  const url = codec.buildStreamUrl?.(ref.baseUrl, ref.model) ?? codec.buildUrl(ref.baseUrl, ref.model);
  const body = await codec.encodeRequest(encodeInput(ref, messages, opts, true));
  const requestImageUrls = findImageUrls(body);
  console.log(`[llm] final request image URLs: hasImageUrl=${requestImageUrls.length > 0} count=${requestImageUrls.length}`, requestImageUrls);
  const apiKey = resolveApiKey(ref, opts?.apiKey);

  const startTime = Date.now();
  const seq = ++logSeq;
  const streamTimeoutMs = opts?.timeout ?? LLM_TIMEOUT_MS;
  const maxRetries = opts?.maxRetries ?? 3;

  // 请求体在各次重试间不变：超限是确定性失败，发送前一次性预检，
  // 不进入退避重试（避免同一超大请求体被无谓重发）。
  const payload = JSON.stringify(body);
  assertRequestBodySize(payload);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const cs = combinedSignal(opts?.signal, streamTimeoutMs);
    try {
      let res: Response;
      let errorBody = "";
      try {
        cs.signal.throwIfAborted();
        res = await fetchLlm(url, {
          method: "POST",
          headers: requestHeaders(codec, apiKey, true),
          body: payload,
          signal: cs.signal,
        });
        cs.signal.throwIfAborted();
        // 响应头已到达：网关存活，重置不活跃计时器，等待首 token
        cs.resetTimeout();
        if (!res.ok) {
          errorBody = await res.text().catch(() => "");
          cs.signal.throwIfAborted();
          cs.stopTimeout();
        }
      } catch (e) {
        cs.stopTimeout();
        // 用户取消原样抛出；只有真正的流式不兼容才回退非流式。
        opts?.signal?.throwIfAborted();
        const err = e instanceof Error ? e : new Error(String(e));

        // 我方不活跃超时：退避重试；耗尽后记录日志并抛出（不回退非流式——
        // 同一网关只会再挂一次）。cs.signal.aborted 兜底 AbortError 包装的情况。
        if (isLlmTimeoutError(err) || cs.signal.aborted) {
          if (attempt < maxRetries) {
            const retryDelay = (attempt + 1) * 3000; // 第1次3秒，第2次6秒，第3次9秒
            console.log(`[llm] Stream 请求超时，${Math.round(retryDelay)}ms 后重试 (attempt ${attempt + 1}/${maxRetries})...`);
            opts?.onRetry?.({
              attempt: attempt + 1,
              maxRetries,
              delayMs: retryDelay,
              reason: "timeout",
            });
            await delay(retryDelay, opts?.signal);
            continue;
          }
          writeCallLog({
            seq,
            timestamp: timestampStr(),
            purpose: opts?.purpose ?? "unknown",
            model: logModel(ref),
            messages,
            tools: opts?.tools,
            temperature: opts?.temperature,
            maxTokens: opts?.maxTokens,
            response: null,
            streaming: true,
            durationMs: Date.now() - startTime,
            error: err.message,
            taskId: opts?.taskId,
          });
          throw err;
        }

        // 如果还有重试机会，延迟后重试
        if (attempt < maxRetries) {
          const retryDelay = (attempt + 1) * 3000; // 第1次3秒，第2次6秒，第3次9秒
          console.log(`[llm] Stream request error, retrying in ${Math.round(retryDelay)}ms (attempt ${attempt + 1}/${maxRetries})...`);
          opts?.onRetry?.({
            attempt: attempt + 1,
            maxRetries,
            delayMs: retryDelay,
            reason: "network",
          });
          await delay(retryDelay, opts?.signal);
          continue;
        }

        return chatCompletion(ref, messages, opts);
      }

      if (!res.ok) {
        const text = errorBody;
        // 上下文超限是确定性失败：重发或回退非流式都只会得到同样的 400，
        // 这里直接记录 error 日志并抛出，不走回退/重试。
        if (isContextLengthExceededError(res.status, text)) {
          void recordContextLengthError(res.status, text, {
            purpose: opts?.purpose ?? "unknown",
            taskId: opts?.taskId,
            model: logModel(ref),
            messages,
            streaming: true,
            attempt,
            maxRetries,
          });
          writeCallLog({
            seq,
            timestamp: timestampStr(),
            purpose: opts?.purpose ?? "unknown",
            model: logModel(ref),
            messages,
            tools: opts?.tools,
            temperature: opts?.temperature,
            maxTokens: opts?.maxTokens,
            response: null,
            streaming: true,
            durationMs: Date.now() - startTime,
            error: httpError(ref, res.status, text, opts?.apiKey).message,
            taskId: opts?.taskId,
          });
          const err = httpError(ref, res.status, text, opts?.apiKey);
          throw err;
        }
        if (codec.shouldFallbackToNonStream(res.status, text)) {
          return chatCompletion(ref, messages, opts);
        }
        
        const err = httpError(ref, res.status, text, opts?.apiKey);

        // 如果是可重试的错误且还有重试机会，则延迟后重试
        if (isRetryableStatus(res.status, text) && attempt < maxRetries) {
          const retryDelay = (attempt + 1) * 3000; // 第1次3秒，第2次6秒，第3次9秒
          console.log(`[llm] Stream HTTP ${res.status} error, retrying in ${Math.round(retryDelay)}ms (attempt ${attempt + 1}/${maxRetries})...`);
          opts?.onRetry?.({
            attempt: attempt + 1,
            maxRetries,
            delayMs: retryDelay,
            reason: `http_${res.status}`,
          });
          await delay(retryDelay, opts?.signal);
          continue;
        }
        
        writeCallLog({
          seq,
          timestamp: timestampStr(),
          purpose: opts?.purpose ?? "unknown",
          model: logModel(ref),
          messages,
          tools: opts?.tools,
          temperature: opts?.temperature,
          maxTokens: opts?.maxTokens,
          response: null,
          streaming: true,
          durationMs: Date.now() - startTime,
          error: err.message,
          taskId: opts?.taskId,
        });
        throw err;
      }

      const ctype = res.headers.get("content-type") ?? "";
      if (!ctype.includes("text/event-stream") && !ctype.includes("application/x-ndjson")) {
        // 供应商忽略流式参数，直接返回 JSON。
        try {
          cs.signal.throwIfAborted();
          const json = await res.json();
          cs.signal.throwIfAborted();
          cs.stopTimeout();
          const decoded = codec.decodeResponse(json);
          if (decoded.choices?.length) {
            const content = decoded.choices[0]?.message?.content ?? "";
            if (content) opts?.onDelta?.(content);
            cs.signal.throwIfAborted();
            writeCallLog({
              seq,
              timestamp: timestampStr(),
              purpose: opts?.purpose ?? "unknown",
              model: logModel(ref),
              messages,
              tools: opts?.tools,
              temperature: opts?.temperature,
              maxTokens: opts?.maxTokens,
              response: decoded,
              streaming: true,
              durationMs: Date.now() - startTime,
              taskId: opts?.taskId,
            });
            return decoded;
          }
        } catch {
          opts?.signal?.throwIfAborted();
        }
        return chatCompletion(ref, messages, opts);
      }

      if (!res.body) {
        opts?.signal?.throwIfAborted();
        return chatCompletion(ref, messages, opts);
      }

      const { signal } = cs;
      const decoder = new TextDecoder();
      const guardDelta = (callback?: (text: string) => void) => callback && ((text: string) => {
        signal.throwIfAborted();
        callback(text);
      });
      const parser = codec.createStreamParser({
        onDelta: guardDelta(opts?.onDelta),
        onThinkingDelta: guardDelta(opts?.onThinkingDelta),
      });
      const framer = createSseFramer((event) => {
        signal.throwIfAborted();
        parser.feed(event);
      });
      const reader = res.body.getReader();
      const onAbort = () => {
        // cancel 会解除挂起的 read；不等待底层清理，也不让清理错误覆盖取消原因。
        try {
          void reader.cancel(signal.reason).catch(() => {});
        } catch {
          // fetch 可能已经关闭了响应体。
        }
      };

      try {
        try {
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
          signal.throwIfAborted();
          while (true) {
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            // 任何字节到达（包括心跳）都只续期，不更换本次 fetch 的 signal。
            if (value && value.length > 0) cs.resetTimeout();
            framer.push(decoder.decode(value, { stream: true }));
            signal.throwIfAborted();
          }
          framer.flush();
          signal.throwIfAborted();
        } finally {
          signal.removeEventListener("abort", onAbort);
          cs.stopTimeout();
          try {
            reader.releaseLock();
          } catch {
            // 清理失败不能覆盖取消或读取错误。
          }
        }
      } catch (e) {
        // 用户取消原样抛出
        opts?.signal?.throwIfAborted();
        const err = e instanceof Error ? e : new Error(String(e));
        const isTimeout = isLlmTimeoutError(err) || cs.signal.aborted;

        if (isTimeout) {
          const timeoutErr = isLlmTimeoutError(err)
            ? err
            : new LlmTimeoutError(streamTimeoutMs);
          if (attempt < maxRetries) {
            const retryDelay = (attempt + 1) * 3000; // 第1次3秒，第2次6秒，第3次9秒
            console.log(`[llm] Stream 读取超时，${Math.round(retryDelay)}ms 后重试 (attempt ${attempt + 1}/${maxRetries})...`);
            opts?.onRetry?.({
              attempt: attempt + 1,
              maxRetries,
              delayMs: retryDelay,
              reason: "timeout",
            });
            await delay(retryDelay, opts?.signal);
            continue;
          }
          writeCallLog({
            seq,
            timestamp: timestampStr(),
            purpose: opts?.purpose ?? "unknown",
            model: logModel(ref),
            messages,
            tools: opts?.tools,
            temperature: opts?.temperature,
            maxTokens: opts?.maxTokens,
            response: null,
            streaming: true,
            durationMs: Date.now() - startTime,
            error: timeoutErr.message,
            taskId: opts?.taskId,
          });
          throw timeoutErr;
        }

        // 其他流读取错误：记录日志后原样抛出（保持原有行为）
        writeCallLog({
          seq,
          timestamp: timestampStr(),
          purpose: opts?.purpose ?? "unknown",
          model: logModel(ref),
          messages,
          tools: opts?.tools,
          temperature: opts?.temperature,
          maxTokens: opts?.maxTokens,
          response: null,
          streaming: true,
          durationMs: Date.now() - startTime,
          error: err.message,
          taskId: opts?.taskId,
        });
        throw err;
      }

      let response: ChatResponse;
      signal.throwIfAborted();
      try {
        response = parser.finish();
      } catch (e) {
        opts?.signal?.throwIfAborted();
        const empty = e instanceof Error && e.message === "empty stream";
        
        // 如果是空流错误且还有重试机会，则延迟后重试
        if (empty && attempt < maxRetries) {
          const retryDelay = (attempt + 1) * 3000; // 第1次3秒，第2次6秒，第3次9秒
          console.log(
            `[llm] Empty stream from ${ref.model}, retrying in ${Math.round(retryDelay)}ms (attempt ${attempt + 1}/${maxRetries})...`
          );
          await delay(retryDelay, opts?.signal);
          continue; // 重试整个请求
        }
        
        // 空流是服务端偶发故障，保留普通 Error（可被上层退避重试）；
        // 其余 finish() 失败都是响应体解码问题，包成 LlmDecodeError，
        // 让 harness 层的 withRetry 识别为不可重试并立即抛出。
        const err = empty
          ? new Error(
              `Stream completed but received no content, tool_calls, or finish_reason from ${ref.model} (empty stream). ` +
                `This may indicate a server-side issue with the model deployment or streaming compatibility.`,
            )
          : isLlmDecodeError(e)
            ? (e as Error)
            : new LlmDecodeError(e instanceof Error ? e.message : String(e), { cause: e });
        writeCallLog({
          seq,
          timestamp: timestampStr(),
          purpose: opts?.purpose ?? "unknown",
          model: logModel(ref),
          messages,
          tools: opts?.tools,
          temperature: opts?.temperature,
          maxTokens: opts?.maxTokens,
          response: null,
          streaming: true,
          durationMs: Date.now() - startTime,
          error: err.message,
          taskId: opts?.taskId,
        });
        throw err;
      }

      writeCallLog({
        seq,
        timestamp: timestampStr(),
        purpose: opts?.purpose ?? "unknown",
        model: logModel(ref),
        messages,
        tools: opts?.tools,
        temperature: opts?.temperature,
        maxTokens: opts?.maxTokens,
        response,
        streaming: true,
        durationMs: Date.now() - startTime,
        taskId: opts?.taskId,
      });

      return response;
    } finally {
      cs.cancel();
    }
  }

  // 所有重试都失败后，应该不会到达这里
  throw new Error("Stream request failed after all retries");
}

// 由宿主注入模型专用传输，不改变其他模块的网络行为。
type LlmFetch = (url: string, init: RequestInit) => Promise<Response>;
let transport: LlmFetch | undefined;

export function setLlmFetch(value: LlmFetch | undefined): void {
  transport = value;
}

export function fetchLlm(url: string, init: RequestInit): Promise<Response> {
  return transport ? transport(url, init) : fetch(url, init);
}
