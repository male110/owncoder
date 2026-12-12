import { fail, ok } from "./shared.ts";
import { validateExtractNotes } from "../loop/extract-store.ts";
import type { ToolContext, ToolResult } from "./types.ts";

function normalizeLineRange(value: string): string | undefined {
  const ranges: Array<[number, number]> = [];
  for (const part of value.split(",")) {
    const match = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part);
    if (!match) return undefined;
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      return undefined;
    }
    ranges.push([start, end]);
  }
  if (!ranges.length) return undefined;
  ranges.sort(([a], [b]) => a - b);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && start <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged.map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(",");
}
export async function toolSaveExtract(
  ctx: ToolContext,
  path: string,
  lineRange: string,
  notes: string,
): Promise<ToolResult> {
  const store = ctx.extractStore;
  if (!store) return fail("save_extract 当前不可用：宿主未注入摘录存储。");
  const range = normalizeLineRange(lineRange);
  if (range === undefined) {
    return fail("save_extract 参数错误：lineRange 必须是正整数行号或起始行不大于结束行的范围，可用逗号分隔多段，例如 \"7,10-42,55-59\"。");
  }
  const invalid = validateExtractNotes(notes);
  if (invalid) return fail(`save_extract 参数错误：${invalid}`);
  const saved = store.save(path, range, notes);
  if ("reason" in saved) {
    // 本轮没有读到该文件（或已被压缩）：no-op，不报错，交回模型一句说明即可。
    return ok(`Skipped: ${saved.reason}`);
  }
  return ok(
    `Extract saved for ${path} (${range}). From the next iteration the full read_file result ` +
      `is replaced in context by this extract; the original is kept and can be re-read with read_file.`,
  );
}
