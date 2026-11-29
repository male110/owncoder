import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { ToolContext, ToolResult } from "./types.ts";
import { fail, normalizeInputPath, normalizeRel, ok, toAbs } from "./shared.ts";
import { assertSearchPathInside, createGlobMatcher, isSkipDirName, isSoftSkipDirName, searchErrorDetail } from "./fs-shared.ts";
import { loadWorkspaceIgnoreRules, pathIgnored, type IgnoreRule } from "./grep.ts";

export { createGlobMatcher, normalizeGlobPattern, globPatternToRegExp } from "./fs-shared.ts";

/** 默认不限结果数；调用方可显式指定正整数上限。 */
export const GLOB_MAX_RESULTS = 0;

/**
 * Find workspace files by glob pattern. The traversal shares grep's ignore
 * rules so .gitignore and workflow extraIgnore are always respected.
 */
export async function toolGlob(
  ctx: ToolContext,
  pattern: string,
  path: string = ".",
  maxResults: number = GLOB_MAX_RESULTS,
  options?: { unrestricted?: boolean; offset?: number },
): Promise<ToolResult> {
  if (!pattern || !pattern.trim()) return fail("glob requires a non-empty pattern");

  const searchPath = normalizeInputPath(path);
  const root = toAbs(ctx.workspaceRoot, searchPath);
  if (maxResults !== undefined && (!Number.isSafeInteger(maxResults) || maxResults < 0)) {
    return fail(`glob maxResults 必须是非负安全整数，收到 ${String(maxResults)}`);
  }
  const cap = maxResults === 0 ? Infinity : maxResults ?? GLOB_MAX_RESULTS;
  const offset = options?.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) return fail(`glob offset 必须是非负安全整数，收到 ${String(offset)}`);

  let rootStat;
  try {
    await assertSearchPathInside(ctx.workspaceRoot, root);
    rootStat = await fs.stat(root);
  } catch (error) {
    return fail(`glob 无法访问目录 "${path}"：${searchErrorDetail(error)}`);
  }
  if (!rootStat.isDirectory()) return fail(`glob path must be a directory: "${path}"`);

  let matcher: (relativePath: string, fileName: string) => boolean;
  try {
    matcher = createGlobMatcher(pattern);
  } catch {
    return fail(`glob pattern cannot be compiled: "${pattern}"`);
  }

  const ignoreRules: IgnoreRule[] = options?.unrestricted ? [] : await loadWorkspaceIgnoreRules(
    ctx.workspaceRoot,
    ctx.workflow.index?.extraIgnore ?? [],
  );
  // 用户显式指定的搜索起点：即使它本身（或其后代）命中 .gitignore/extraIgnore
  // 也不跳过——显式路径优先于所有忽略规则。
  const explicitRootRel = normalizeRel(ctx.workspaceRoot, root);
  const isExplicitRoot = (rel: string): boolean =>
    rel === explicitRootRel || (explicitRootRel !== "" && rel.startsWith(`${explicitRootRel}/`));
  const matches: Array<{ path: string; mtimeMs: number }> = [];
  const diagnostics: string[] = [];
  const visited = new Set<string>();

  async function walk(dir: string): Promise<void> {
    ctx.signal?.throwIfAborted();
    let items;
    try {
      await assertSearchPathInside(ctx.workspaceRoot, dir);
      const canonical = await fs.realpath(dir);
      if (visited.has(canonical)) return;
      visited.add(canonical);
      items = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      diagnostics.push(`${dir}: ${searchErrorDetail(error)}`);
      return;
    }
    for (const item of items) {
      ctx.signal?.throwIfAborted();
      const full = join(dir, item.name);
      const rel = normalizeRel(ctx.workspaceRoot, full);
      const exempt = options?.unrestricted || isExplicitRoot(rel);
      let info: Pick<typeof item, "isDirectory" | "isFile"> = item;
      try {
        await assertSearchPathInside(ctx.workspaceRoot, full);
        if (item.isSymbolicLink()) info = await fs.stat(full);
      } catch (error) {
        diagnostics.push(`${full}: ${searchErrorDetail(error)}`);
        continue;
      }
      if (info.isDirectory()) {
        if (!exempt && (isSkipDirName(item.name) || isSoftSkipDirName(item.name) || pathIgnored(rel, true, ignoreRules))) continue;
        await walk(full);
        continue;
      }
      if (!info.isFile() || (!exempt && pathIgnored(rel, false, ignoreRules))) continue;

      const relativeToSearch = normalizeRel(root, full);
      if (!matcher(relativeToSearch, item.name)) continue;
      try {
        const stat = await fs.stat(full);
        matches.push({ path: rel, mtimeMs: stat.mtimeMs });
      } catch (error) {
        diagnostics.push(`${full}: ${searchErrorDetail(error)}`);
      }
    }
  }

  await walk(root);
  matches.sort((a, b) => {
    const byTime = b.mtimeMs - a.mtimeMs;
    return byTime === 0 ? a.path.localeCompare(b.path) : byTime;
  });

  const truncated = matches.length - offset > cap;
  const files = matches.slice(offset, offset + cap).map((entry) => entry.path);
  const notice = truncated
    ? `\n[${cap} files shown, results truncated — narrow the path or pattern, or raise maxResults]`
    : "";
  const output = (files.join("\n") || "No files found") + notice;
  return diagnostics.length
    ? fail(`${output}\n[glob 未完整扫描]\n${diagnostics.join("\n")}`)
    : ok(output);
}
