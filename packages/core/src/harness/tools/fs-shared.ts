import { createReadStream, promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { ToolContext, ToolResult } from "./types.ts";
import { normalizeInputPath, normalizeRel, toAbs } from "./shared.ts";

/**
 * fs 工具簇的跨工具共享部分：读取预算常量（从 fs.ts 搬来，公开面不变）、
 * 目录扫描跳过判断、行读取器关闭、变更结果构造、编辑路径解析、特性名推断。
 * 各工具实现见同目录 read-file.ts / grep.ts / apply-patch.ts 等独立文件。
 */

/** 搜索工具的词法边界与真实路径边界；允许工作区内部链接，拒绝越界目标。 */
export async function assertSearchPathInside(workspaceRoot: string, target: string): Promise<void> {
  const inside = (root: string, path: string) => {
    const rel = relative(root, path);
    if (isAbsolute(rel) || rel.split(/[/\\]/u).includes("..")) {
      throw new Error(`路径超出工作区：${target}（工作区：${workspaceRoot}）`);
    }
  };
  inside(resolve(workspaceRoot), resolve(target));
  inside(await fs.realpath(workspaceRoot), await fs.realpath(target));
}

export function searchErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code && !error.message.includes(code) ? `${code}: ${error.message}` : error.message;
  }
  return String(error) || "未知错误";
}

/** Whole-file reads (no offset/limit) are rejected at or above this size; call read_outline first. */
export const WHOLE_FILE_READ_BYTES = 10_000;
/** Alias for the whole-file size cap. */
export const LARGE_FILE_READ_BYTES = WHOLE_FILE_READ_BYTES;
/** Retained for compatibility with callers that import the historical budget constant. */
export const READ_FILE_OUTPUT_BUDGET = 256_000;
/** grep never materializes files larger than this (aligned with the index scanner). */
export const GREP_MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Named generated / vendor directories skipped by grep and recursive list_dir.
 * Any directory whose name starts with "." is also skipped (see isSkipDirName).
 */
export const SKIP_SCAN_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "__pycache__",
  "venv",
  "vendor",
  "third_party",
  "coverage",
]);

export function isSkipDirName(name: string): boolean {
  if (name.startsWith(".")) return true;
  if (SKIP_SCAN_DIRS.has(name)) return true;
  return process.platform === "win32" && SKIP_SCAN_DIRS.has(name.toLowerCase());
}

/**
 * 默认搜索遍历额外跳过的目录（文档/站点/发布产物）：grep/glob 从工作区
 * 根遍历时跳过，减少无关命中；但用户显式指定这些目录（或其子路径）为
 * 搜索根时放行——显式路径优先于软忽略。与 SKIP_SCAN_DIRS 的硬过滤
 * （node_modules/dist 等，显式根也跳过）区分。
 */
export const SOFT_SKIP_SCAN_DIRS = new Set(["website", "docs", "release"]);

export function isSoftSkipDirName(name: string): boolean {
  if (SOFT_SKIP_SCAN_DIRS.has(name)) return true;
  return process.platform === "win32" && SOFT_SKIP_SCAN_DIRS.has(name.toLowerCase());
}

export function closeLineReader(
  input: ReturnType<typeof createInterface>,
  stream: ReturnType<typeof createReadStream>,
): void {
  try {
    input.close();
  } catch {
    /* ignore */
  }
  stream.destroy();
}

export function okMutation(output: string, ...paths: string[]): ToolResult {
  return {
    ok: true,
    output,
    metadata: { kind: "file_mutation", paths },
  };
}

/** 无法读取时不把未知内容当成“文件不存在”。 */
export async function fileFingerprint(path: string): Promise<string | null | undefined> {
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

export function resolveEditPath(ctx: ToolContext, path: string): { abs: string; rel: string; external: boolean } {
  const abs = toAbs(ctx.workspaceRoot, normalizeInputPath(path));
  const rel = normalizeRel(ctx.workspaceRoot, abs);
  const external = rel === ".." || rel.startsWith("../") || isAbsolute(rel);
  return { abs, rel: external ? abs : rel, external };
}

/** Infer a feature name from the first markdown heading in content. */
export function inferFeatureFromContent(content: string): string {
  try {
    const tree = fromMarkdown(content);
    for (const node of tree.children) {
      if (node.type === "heading" && node.depth === 1 && "children" in node && node.children?.length) {
        let text = "";
        for (const child of node.children) {
          if ("value" in child && typeof child.value === "string") {
            text += child.value;
          }
        }
        text = text.trim();
        if (text) {
          return text.replace(/^(spec|design|prd|产品需求|需求|设计)\s*文档?\s*[:：]?\s*/i, "").trim();
        }
      }
    }
  } catch {
    // fallback to regex if AST parsing fails
    const m = content.match(/^#\s+(.+)$/m);
    if (!m) return "";
    let title = m[1]!.trim();
    title = title.replace(/^(spec|design|prd|产品需求|需求|设计)\s*文档?\s*[:：]?\s*/i, "").trim();
    return title.trim();
  }
  return "";
}

// ── glob 模式 → 正则（glob 与 grep 共用） ─────────────────────────────────

/**
 * Compile a glob pattern into a matcher testing both the path relative to the
 * search root and (when the pattern contains no "/") the bare file name.
 * Throws when the pattern cannot be compiled to a valid RegExp.
 */
export function createGlobMatcher(
  pattern: string,
  ignoreCase = true,
): (relativePath: string, fileName: string) => boolean {
  const normalized = normalizeGlobPattern(pattern);
  const flags = ignoreCase ? "i" : "";
  const regex = new RegExp(globPatternToRegExp(normalized).source, flags);
  const basenameRegex = normalized.includes("/")
    ? undefined
    : new RegExp(globPatternToRegExp(normalized).source, flags);

  return (relativePath, fileName) =>
    regex.test(relativePath) || (basenameRegex ? basenameRegex.test(fileName) : false);
}

export function normalizeGlobPattern(pattern: string): string {
  return pattern.replaceAll("\\", "/").replace(/^\.\//, "").trim();
}

export function globPatternToRegExp(pattern: string): RegExp {
  let regex = "^";

  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    const next = pattern[index + 1];

    if (char === "*") {
      if (next === "*") {
        const afterNext = pattern[index + 2];
        if (afterNext === "/") {
          regex += "(?:.*/)?";
          index += 2;
        } else {
          regex += ".*";
          index += 1;
        }
      } else {
        regex += "[^/]*";
      }
      continue;
    }

    if (char === "?") {
      regex += "[^/]";
      continue;
    }

    if (char === "{") {
      const end = pattern.indexOf("}", index + 1);
      if (end > index) {
        const alternatives = pattern
          .slice(index + 1, end)
          .split(",")
          .map(escapeRegex)
          .join("|");
        regex += `(?:${alternatives})`;
        index = end;
        continue;
      }
    }

    regex += escapeRegex(char);
  }

  regex += "$";
  return new RegExp(regex);
}

function escapeRegex(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

// ── 文件类型过滤（类型名 → 扩展名表） ─────────────────────────────────────

/**
 * Known file-type → extension mappings for the grep `type` filter.
 * Unknown types fall back to a literal `.<type>` extension match.
 */
export const FILE_TYPE_EXTENSION_MAP: Record<string, string[]> = {
  c: [".c", ".h"],
  cpp: [".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx"],
  csharp: [".cs"],
  css: [".css"],
  go: [".go"],
  html: [".html", ".htm"],
  java: [".java"],
  js: [".js", ".jsx", ".mjs", ".cjs"],
  json: [".json", ".jsonc"],
  markdown: [".md", ".markdown"],
  md: [".md", ".markdown"],
  py: [".py"],
  python: [".py"],
  rs: [".rs"],
  rust: [".rs"],
  sh: [".sh", ".bash", ".zsh"],
  ts: [".ts", ".tsx", ".mts", ".cts"],
  tsx: [".tsx"],
  txt: [".txt"],
  yaml: [".yaml", ".yml"],
};

/** Case-insensitive type filter with alias support; unknown types match `.<type>` literally. */
export function matchesFileType(path: string, type: string): boolean {
  const normalized = type.toLowerCase().replace(/^\./, "");
  const extension = extname(path).toLowerCase();
  const known = FILE_TYPE_EXTENSION_MAP[normalized];
  if (known) return known.includes(extension);
  return extension === `.${normalized}`;
}
