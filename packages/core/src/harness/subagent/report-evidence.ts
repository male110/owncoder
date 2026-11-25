/**
 * dispatch_agent 结果的内联读取证据（方案 C）。
 *
 * Explore 报告改为引用式结构（结论 + `path:Lx-Ly` + 预算内摘录）之后，
 * 父循环仍可能需要「看一眼子代理刚读过的区间」。这里从子代理 transcript
 * 中提取 read_file 的工具结果，以带行号的 snippet 块附加在 dispatch_agent
 * 结果尾部，父循环不必为此再发一次 read_file。
 *
 * 约束：
 * - 只保留 report 文本中出现的路径（报告没引用的读取是探索噪声）
 * - 单条 ≤800 字符、最多 8 条、总额 ≤4000 字符（硬上限）
 * - transcript 结构异常静默降级为空（不抛错、不输出空块）
 * - 正文已由 read-file.ts 脱敏，这里不二次脱敏
 */
import type { ChatMessage } from "@owncoder/llm";

/** 单条证据字符上限（含 `path:Lx-Ly` 行）。 */
export const EVIDENCE_ENTRY_MAX_CHARS = 800;
/** 一次 dispatch 最多内联的证据条数。 */
export const EVIDENCE_MAX_ENTRIES = 8;
/** 证据块总字符上限（含标题行）。 */
export const EVIDENCE_BLOCK_MAX_CHARS = 4000;

export interface ReadEvidence {
  path: string;
  /** 起始行（1-based）。 */
  startLine: number;
  /** 结束行（含）。 */
  endLine: number;
  /** 文件总行数（子代理读取时的值）。 */
  totalLines: number;
  /** read_file 工具结果正文（已带行号前缀、已脱敏）。 */
  body: string;
}

function parseReadArgs(raw: unknown): { file_path?: string; offset?: number; limit?: number } | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as { file_path?: string; offset?: number; limit?: number };
  } catch {
    return null;
  }
}

/**
 * 从子代理 transcript 中提取 report 引用到的 read_file 证据。
 * 结构假设：assistant.tool_calls 与随后的 role:"tool" 消息通过 tool_call_id 配对。
 */
export function extractReadEvidence(transcript: ChatMessage[] | undefined, report: string): ReadEvidence[] {
  if (!Array.isArray(transcript) || !report) return [];
  const wanted = (path: string) => path && report.includes(path);
  const toolCalls = new Map<string, { path: string; offset: number; limit: number }>();
  const evidence: ReadEvidence[] = [];
  for (const msg of transcript) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        if (!call || call.function?.name !== "read_file" || typeof call.id !== "string") continue;
        const args = parseReadArgs(call.function.arguments);
        const filePath = args?.file_path;
        if (!filePath || !wanted(filePath)) continue;
        toolCalls.set(call.id, {
          path: filePath,
          offset: Number.isFinite(args!.offset) ? Math.floor(args!.offset!) : 0,
          limit: Number.isFinite(args!.limit) ? Math.floor(args!.limit!) : 0,
        });
      }
      continue;
    }
    if (msg.role === "tool" && typeof msg.tool_call_id === "string") {
      const call = toolCalls.get(msg.tool_call_id);
      toolCalls.delete(msg.tool_call_id);
      if (!call || msg.is_error) continue;
      const content = typeof msg.content === "string" ? msg.content : "";
      if (!content.trim()) continue;
      const header = /\[lines (\d+)-(\d+) of (\d+)\]/.exec(content);
      const startLine = header ? Number(header[1]) : Math.max(call.offset, 1);
      const endLine = header
        ? Number(header[2])
        : call.limit > 0 ? startLine + call.limit - 1 : startLine + content.split(/\r?\n/).length - 1;
      const totalLines = header ? Number(header[3]) : endLine;
      evidence.push({ path: call.path, startLine, endLine, totalLines, body: content });
      if (evidence.length >= EVIDENCE_MAX_ENTRIES) break;
    }
  }
  return evidence;
}

function renderEntry(e: ReadEvidence): string {
  const header = `${e.path}:L${e.startLine}-L${e.endLine} [lines ${e.startLine}-${e.endLine} of ${e.totalLines}]`;
  const budget = EVIDENCE_ENTRY_MAX_CHARS - header.length - 4;
  let body = e.body.trim();
  if (body.length > budget && budget > 0) body = `${body.slice(0, budget)}\n[truncated]`;
  return `--- ${header} ---\n${body}`;
}

/** 渲染证据块；无证据返回空串（不输出空标题）。 */
export function renderEvidenceBlock(evidence: ReadEvidence[]): string {
  if (!evidence.length) return "";
  const headerLine = "[Inline excerpts from subagent reads — may be stale; ALWAYS read_file a file before patching it]";
  const parts: string[] = [headerLine];
  let total = headerLine.length;
  for (const e of evidence) {
    const block = renderEntry(e);
    if (total + block.length + 1 > EVIDENCE_BLOCK_MAX_CHARS) break;
    parts.push(block);
    total += block.length + 1;
  }
  if (parts.length === 1) return "";
  return parts.join("\n");
}
