/**
 * 大 read_file 结果的摘录压缩（观察改写）。
 *
 * read_file 结果不设上限。模型看过全文后，后续每一轮都要为这份正文重新付费；
 * 这里要求模型每次收到文件内容后都调用 save_extract：把仍有用的片段按原文存下来，
 * 或写明「这里没有我需要的内容」。下一轮迭代开始时再把消息历史里那份大结果
 * 替换成「路径 + 行区间 + 逐字摘录」——不论结果大小，只要 save_extract 命中就替换。
 *
 * 模型看过某个大结果（超过 EXTRACT_COMPRESS_THRESHOLD_CHARS）后没有调用 save_extract，
 * 即视为该结果里没有它需要的信息：同样被替换成「没有你需要的内容」占位（原文仍可用
 * read_file 重读）。未达阈值的小结果未保存时保持原样，不会被自动替换。
 *
 * 时机：工具结果在 LLM 调用之后才写入消息历史，模型要到下一轮调用才看得到全文。
 * 因此 apply()（每轮 LLM 调用之前执行）对未保存的大结果放行一轮，模型看过之后
 * 仍不调用 save_extract 的才替换；已保存的摘录在下一轮 apply 立即生效。
 *
 * 原始结果保存在本模块的循环外存储里（不进入消息历史），后续可恢复。
 */

/** 超过该长度的 read_file 结果在未调用 save_extract 时会被自动替换为无内容占位；小结果只在 save_extract 命中时替换。 */
export const EXTRACT_COMPRESS_THRESHOLD_CHARS = 12_000;

/** save_extract 的 notes 长度上限，防止摘录本身变成又一份大结果。 */
export const EXTRACT_NOTES_MAX_CHARS = 4_000;

export interface SavedExtract {
  /** 被压缩的 read_file 工具调用 id（即对应 tool 消息的 tool_call_id）。 */
  toolCallId: string;
  path: string;
  lineRange: string;
  /** 逐字摘录（不转述）。 */
  notes: string;
  /** 是否已被应用到消息历史；已应用的不再二次处理。 */
  applied: boolean;
}

/** 一条已写入消息历史、尚未处理的大 read_file 结果。 */
interface ExtractCandidate {
  /** 规范化路径键，save_extract 按它匹配。 */
  key: string;
  path: string;
  /** read_file 实际返回的行区间（元数据缺失时为空串）。 */
  lineRange: string;
  /** 结果是否超过自动压缩阈值：只有超过的未保存候选才会被替换为无内容占位。 */
  autoCompress: boolean;
  /** 模型是否已有机会看到全文（经历过一次 apply）。 */
  seen: boolean;
}

/** 循环外存储：按 tool_call_id 保存摘录，并保留原始结果以便恢复。 */
export class ExtractStore {
  private readonly extracts = new Map<string, SavedExtract>();
  private readonly originals = new Map<string, string>();
  /** 尚未处理的大 read_file 结果：tool_call_id → 候选。 */
  private readonly candidates = new Map<string, ExtractCandidate>();

  /**
   * 为某个 read_file 结果登记摘录（或「没有需要的内容」的记录）。
   * 返回被替换目标的 tool_call_id；没有可压缩的大结果时返回原因。
   */
  save(path: string, lineRange: string, notes: string): { toolCallId: string } | { reason: string } {
    const key = normalizeExtractPath(path);
    if (!key) return { reason: "path is required." };
    const target = this.findTarget(key);
    if (!target) {
      return {
        reason:
          `No read_file result for "${path}" is pending in this run, so nothing was compressed ` +
          `(it was not read in this turn, or it has already been compressed). ` +
          `If you need lines from this file now, call read_file again with offset/limit.`,
      };
    }
    const entry: SavedExtract = { toolCallId: target, path, lineRange, notes, applied: false };
    this.extracts.set(target, entry);
    return { toolCallId: target };
  }

  /**
   * 把大 read_file 结果应用到消息历史，每条只处理一次：
   * - 已调用 save_extract：匹配 tool_call_id 的 tool 消息替换为压缩视图；
   * - 未调用 save_extract：模型看过一轮后，替换为「没有你需要的内容」占位。
   */
  apply(messages: { role: string; tool_call_id?: string; content?: string | null }[]): number {
    let replaced = 0;
    for (const entry of this.extracts.values()) {
      if (entry.applied) continue;
      const index = messages.findIndex((m) => m.role === "tool" && m.tool_call_id === entry.toolCallId);
      if (index < 0) {
        entry.applied = true;
        continue;
      }
      const message = messages[index]!;
      this.originals.set(entry.toolCallId, message.content ?? "");
      message.content = renderCompressedExtract(entry);
      entry.applied = true;
      this.candidates.delete(entry.toolCallId);
      replaced++;
    }
    for (const [toolCallId, candidate] of this.candidates) {
      const index = messages.findIndex((m) => m.role === "tool" && m.tool_call_id === toolCallId);
      if (index < 0) {
        this.candidates.delete(toolCallId);
        continue;
      }
      // 未达阈值的小结果：只在 save_extract 命中时替换，未保存时永远保持原样。
      if (!candidate.autoCompress) continue;
      if (!candidate.seen) {
        // 刚写入历史：模型要到本次 LLM 调用才看得到全文，留给它调用 save_extract 的机会。
        candidate.seen = true;
        continue;
      }
      const message = messages[index]!;
      this.originals.set(toolCallId, message.content ?? "");
      message.content = renderUnsavedExtract(candidate.path, candidate.lineRange);
      this.candidates.delete(toolCallId);
      replaced++;
    }
    return replaced;
  }

  /** 取回被压缩结果的原文（未被压缩过时返回 undefined）。 */
  original(toolCallId: string): string | undefined {
    return this.originals.get(toolCallId);
  }

  /**
   * 记录一次 read_file 结果（由 loop 在结果写入 messages 后调用）：不论大小都可被
   * save_extract 命中替换；只有超过阈值的未保存结果才会被自动替换为无内容占位。
   * lineRange 是 read_file 实际返回的行区间，用于无内容占位。
   */
  registerCandidate(toolCallId: string, path: string, output: string, lineRange = ""): void {
    const key = normalizeExtractPath(path);
    if (!key) return;
    if (this.extracts.has(toolCallId)) return;
    this.candidates.set(toolCallId, {
      key,
      path,
      lineRange,
      autoCompress: output.length >= EXTRACT_COMPRESS_THRESHOLD_CHARS,
      seen: false,
    });
  }

  /** 当前尚未处理、且未被 save_extract 命中的候选数（测试与诊断用）。 */
  get candidateCount(): number {
    return this.candidates.size;
  }

  /** 优先精确匹配；没有时退回路径段后缀匹配（模型传绝对路径、元数据是相对路径）。 */
  private findTarget(pathKey: string): string | null {
    let latest: string | null = null;
    let latestSuffix: string | null = null;
    for (const [id, candidate] of this.candidates) {
      if (this.extracts.has(id)) continue;
      if (candidate.key === pathKey) latest = id;
      else if (isPathSuffixMatch(candidate.key, pathKey)) latestSuffix = id;
    }
    return latest ?? latestSuffix;
  }
}

/** 绝对路径与工作区相对路径指向同一文件时，按路径段后缀匹配（如 "E:/ws/a.txt" ↔ "a.txt"）。 */
function isPathSuffixMatch(a: string, b: string): boolean {
  return a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

export function normalizeExtractPath(path: string): string {
  return String(path ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** 压缩后的工具结果视图：声明已压缩、可重读，并保留路径 / 行区间 / 逐字摘录。 */
export function renderCompressedExtract(entry: Pick<SavedExtract, "path" | "lineRange" | "notes">): string {
  return [
    "[read_file result compressed — 已压缩，可重新读取]",
    `path: ${entry.path}`,
    `lines: ${entry.lineRange}`,
    "the verbatim extract below replaced the full content of this result; call read_file again (offset/limit) if you need the surrounding lines.",
    "",
    entry.notes,
  ].join("\n");
}

/** 未调用 save_extract 的大结果视图：告知模型这里被视为没有它需要的内容，需要时可重读。 */
export function renderUnsavedExtract(path: string, lineRange: string): string {
  return [
    "[read_file result compressed — 已压缩，可重新读取]",
    `path: ${path}`,
    `lines: ${lineRange}`,
    "这里没有你需要的内容：你收到这份文件内容后没有调用 save_extract，系统据此判定其中没有你需要的信息。",
    "If you need it after all, call read_file again with offset/limit to re-read the relevant lines.",
  ].join("\n");
}

/** save_extract 的 notes 校验：非空且不超过上限。 */
export function validateExtractNotes(notes: string): string | null {
  if (!notes.trim()) {
    return "notes is required: copy the exact useful snippets from the read_file result instead of paraphrasing them, or state that nothing there was needed.";
  }
  if (notes.length > EXTRACT_NOTES_MAX_CHARS) {
    return `notes is too long (${notes.length} chars; max ${EXTRACT_NOTES_MAX_CHARS}). Keep only the snippets you need verbatim.`;
  }
  return null;
}
