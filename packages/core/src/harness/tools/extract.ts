import { fail, ok } from "./shared.ts";
import { validateExtractNotes } from "../loop/extract-store.ts";
import type { ToolContext, ToolResult } from "./types.ts";

/**
 * save_extract：登记模型对某个 read_file 结果仍需要的信息（逐字摘录，或「这里没有我
 * 需要的内容」）。真正的替换发生在后续迭代的 apply()（见 loop/react.ts），此处只校验
 * 并写入循环外存储。
 */
export async function toolSaveExtract(
  ctx: ToolContext,
  path: string,
  lineRange: string,
  notes: string,
): Promise<ToolResult> {
  const store = ctx.extractStore;
  if (!store) return fail("save_extract 当前不可用：宿主未注入摘录存储。");
  const range = lineRange.trim();
  if (!range) return fail("save_extract 参数错误：lineRange 不能为空，例如 \"10-42\"。");
  if (!/^\d+\s*-\s*\d+$|^\d+$/.test(range)) {
    return fail("save_extract 参数错误：lineRange 必须形如 \"10-42\" 或单个行号。");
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
