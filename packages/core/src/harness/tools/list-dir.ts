import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { ToolContext, ToolResult } from "./types.ts";
import { fail, normalizeInputPath, normalizeRel, ok, toAbs } from "./shared.ts";
import { assertSearchPathInside, searchErrorDetail } from "./fs-shared.ts";

export async function toolList(ctx: ToolContext, path: string = ".", recursive: boolean = false, maxResults: number = 0): Promise<ToolResult> {
  path = normalizeInputPath(path);
  const abs = toAbs(ctx.workspaceRoot, path);
  if (!Number.isSafeInteger(maxResults) || maxResults < 0) return fail(`list_dir maxResults 必须是非负安全整数，收到 ${String(maxResults)}`);
  const cap = maxResults === 0 ? Infinity : maxResults;
  const entries: string[] = [];
  const diagnostics: string[] = [];
  const visited = new Set<string>();
  async function walk(dir: string): Promise<void> {
    ctx.signal?.throwIfAborted();
    await assertSearchPathInside(ctx.workspaceRoot, dir);
    const canonical = await fs.realpath(dir);
    if (visited.has(canonical)) return;
    visited.add(canonical);
    const items = await fs.readdir(dir, { withFileTypes: true });
    for (const it of items) {
      ctx.signal?.throwIfAborted();
      if (entries.length >= cap) return;
      const full = join(dir, it.name);
      const rel = normalizeRel(ctx.workspaceRoot, full);
      try {
        await assertSearchPathInside(ctx.workspaceRoot, full);
        const info = it.isSymbolicLink() ? await fs.stat(full) : it;
        entries.push(info.isDirectory() ? `${rel}/` : rel);
        if (recursive && info.isDirectory()) await walk(full);
      } catch (error) {
        ctx.signal?.throwIfAborted();
        diagnostics.push(`${full}: ${searchErrorDetail(error)}`);
      }
    }
  }
  try {
    await walk(abs);
  } catch (error) {
    ctx.signal?.throwIfAborted();
    return fail(`list_dir 无法列出目录 "${path}"：${searchErrorDetail(error)}`);
  }
  const output = entries.join("\n") || "(empty)";
  return diagnostics.length ? fail(`${output}\n[list_dir 未完整扫描]\n${diagnostics.join("\n")}`) : ok(output);
}
