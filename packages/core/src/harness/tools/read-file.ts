import { promises as fs, createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { redactSecrets, isRedactionEnabled } from "../redact.ts";
import type { ToolContext, ToolResult } from "./types.ts";
import { fail, formatWithLines, normalizeRel, toAbs } from "./shared.ts";
import { assertSearchPathInside, searchErrorDetail } from "./fs-shared.ts";

function readRangeHeader(startLine: number, endLine: number, totalLines: number): string {
  const parts = [`[lines ${startLine}-${endLine} of ${totalLines}]`];
  if (endLine < totalLines) {
    const remaining = totalLines - endLine;
    parts.push(`file continues (${remaining} more lines); read the remaining range in ONE call with read_file offset=${endLine + 1} and limit=${remaining}`);
  }
  return parts.join(" — ");
}

export async function toolRead(
  ctx: ToolContext,
  path: string = ".",
  offset = 0,
  limit = 0,
): Promise<ToolResult> {
  const abs = toAbs(ctx.workspaceRoot, path);
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    await assertSearchPathInside(ctx.workspaceRoot, abs);
    stat = await fs.stat(abs);
    if (!stat.isFile()) return fail(`read_file 路径不是普通文件："${path}"（${stat.isDirectory() ? "EISDIR" : "文件类型不支持"}）。`);
  } catch (e: any) {
    if (e.code === "ENOENT") {
      return fail(
        `⚠️ DO NOT retry read_file("${path}") — this path does not exist.\n\n` +
        `File not found: "${path}"（ENOENT）\n\n` +
        `Locate it first with the glob tool (e.g. glob with pattern "**/*<filename fragment>*") or the grep tool (output_mode "files_with_matches"), then read the confirmed path.\n\n` +
        `⚠️ Retrying the same non-existent path will fail again.`,
      );
    }
    return fail(`read_file 无法读取 "${path}"：${searchErrorDetail(e)}`);
  }
  const rel = normalizeRel(ctx.workspaceRoot, abs);
  ctx.readSet.add(rel);
  // Current-turn evidence cache: unchanged file fingerprints allow replaying a
  // bounded range without another disk read or redaction pass.
  // 对齐 ZCode read.ts 的 file_unchanged 护栏：同一路径同一视图且文件指纹
  // 未变 → 只回一行 wasted-call 提示，不再把同一份正文第二次灌进上下文
  // （同一轮内该 tool_result 已在消息历史里）。readSet 已在上面更新，
  // 先读后写约束不受影响。
  // 例外（方案 B）：命中的是子代理（Explore）留下的条目时，父循环上下文里
  // 还没有那份正文 → 回放缓存正文并带可见命中标记，省掉一次磁盘读。
  if (ctx.evidenceStore) {
    const cached = ctx.evidenceStore.lookupRead(rel, offset, limit, `${stat.size}:${stat.mtimeMs}`);
    if (cached) {
      if (cached.origin === "subagent") {
        return {
          ok: true,
          output:
            `[replayed from Explore subagent read at ${rel}:${cached.rangeLabel}; file unchanged since — re-read with a fresh range or after editing if you need to patch]` +
            `\n${cached.result.output}`,
          metadata: cached.result.metadata ? { ...cached.result.metadata } : undefined,
        };
      }
      return {
        ok: true,
        output:
          `Wasted call — ${rel} is unchanged since your last read of this exact range. ` +
          `Refer to that earlier read_file result instead.`,
        metadata: cached.result.metadata ? { ...cached.result.metadata } : undefined,
      };
    }
  }
  let text: string;
  let rangedTotalLines: number | undefined;
  try {
    if (offset > 0 && limit > 0) {
      const startLine = Math.floor(offset);
      const endLine = startLine + Math.floor(limit) - 1;
      const lines: string[] = [];
      let lineNumber = 0;
      const input = createInterface({ input: createReadStream(abs, { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of input) {
        lineNumber++;
        if (lineNumber >= startLine && lineNumber <= endLine) lines.push(line);
      }
      input.close();
      text = lines.join("\n");
      rangedTotalLines = lineNumber;
    } else {
      text = await fs.readFile(abs, "utf8");
    }
  } catch (e: any) {
    if (e.code === "EISDIR") {
      return fail(`"${path}" is a directory, not a file.`);
    }
    return fail(`read_file 无法读取 "${path}"：${searchErrorDetail(e)}`);
  }
  const allLines = text.split(/\r?\n/);
  const totalLines = rangedTotalLines ?? allLines.length;
  const normalizedOffset = Number.isFinite(offset) ? Math.floor(offset) : 0;
  const normalizedLimit = Number.isFinite(limit) ? Math.floor(limit) : 0;

  const startLine = normalizedOffset > 0 ? Math.min(normalizedOffset, totalLines) : 1;
  const requestedLimit = normalizedLimit > 0 ? normalizedLimit : totalLines;
  const requestedEndIdx = Math.min(startLine - 1 + requestedLimit, totalLines);
  const requestedLines = offset > 0 && limit > 0
    ? allLines.slice(0, Math.max(0, requestedEndIdx - startLine + 1))
    : allLines.slice(startLine - 1, requestedEndIdx);

  // Redact the requested lines so masks never leak. Redaction normally
  // preserves line count; retain a line-safe fallback for custom patterns
  // that happen to span newlines.
  let outputLines = requestedLines;
  if (isRedactionEnabled(ctx.workflow)) {
    const result = redactSecrets(requestedLines.join("\n"), rel, {
      sensitiveFiles: ctx.workflow.secrets?.sensitiveFiles,
      patterns: ctx.workflow.secrets?.patterns,
    });
    outputLines = result.text.split("\n");
    if (outputLines.length !== requestedLines.length) {
      outputLines = requestedLines.map((line) =>
        redactSecrets(line, rel, {
          sensitiveFiles: ctx.workflow.secrets?.sensitiveFiles,
          patterns: ctx.workflow.secrets?.patterns,
        }).text,
      );
    }
    if (result.redacted) {
      console.log(`[redact] ${rel}: ${result.reasons.join(", ")}`);
      // 输出脱敏后的完整内容，方便调试
      for (const line of outputLines) {
        console.log(`[redact]   ${line}`);
      }
    }
  }

  // 完整输出所请求的行，不按字符或字节预算截断；默认读取全文。
  const endLine = requestedEndIdx;
  const hasMore = endLine < totalLines;

  const result: ToolResult = {
    ok: true,
    output: `${readRangeHeader(startLine, endLine, totalLines)}\n${outputLines
      .map((line, i) => formatWithLines(line, startLine + i))
      .join("\n")}`,
    metadata: {
      kind: "read_file",
      contentHash: `${stat.size}:${stat.mtimeMs}`,
      path: rel,
      startLine,
      endLine,
      totalLines,
      hasMore,
      nextOffset: hasMore ? endLine + 1 : undefined,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      evidenceKind: "source",
    },
  };
  // Cache the final redacted output; writes invalidate the path. Subagent loops
  // (exploreLoop) write with origin "subagent" so a parent-loop hit replays the
  // body instead of a wasted-call stub.
  if (ctx.evidenceStore) {
    ctx.evidenceStore.recordRead(rel, offset, limit, `${stat.size}:${stat.mtimeMs}`, result, ctx.subagentOrigin ? "subagent" : "self");
  }
  return result;
}

// ── Knowledge Graph Updater ────────────────────────────────

/* Knowledge graph updates are intentionally limited to mutation tools. */
/*
function updateKGFromRead(ctx: ToolContext, relPath: string, text: string): void {
  if (!ctx.memory) return;

  const symbols = extractDocumentSymbols(text);

  // Build FileNode
  const category: "source" | "test" | "config" | "doc" | "other" =
    relPath.includes(".test.") || relPath.includes(".spec.") || relPath.includes("__tests__")
      ? "test"
      : [".json", ".yaml", ".yml", ".toml", ".config"].some((e) => relPath.endsWith(e))
        ? "config"
        : [".md", ".txt", ".rst"].some((e) => relPath.endsWith(e))
          ? "doc"
          : "source";

  // Detect imports
  const importRe = /(?:import|require)\s*(?:\([\s\S]*?\)|['"]([^'"]+)['"])/g;
  const imports: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(text))) {
    if (m[1] && !m[1].startsWith(".")) {
      imports.push(m[1].split("/")[0] ?? m[1]); // package name
    } else if (m[1]) {
      imports.push(m[1]); // relative path
    }
  }

  ctx.memory.addFileNode({
    path: relPath,
    imports: [...new Set(imports)],
    importedBy: [],
    symbols: symbols.map((s) => ({
      name: s.name,
      kind: s.kind as "function" | "class" | "interface" | "type" | "enum" | "variable" | "module",
      exported: text.includes(`export`) && text.includes(s.name),
      references: [],
      filePath: relPath,
      line: s.line,
    })),
    category,
    complexity: estimateComplexity(text),
    lastModified: Date.now(),
  });

  // Detect patterns
  detectAndStorePatterns(ctx, relPath, text);
}
*/

/*
function estimateComplexity(text: string): number {
  const lines = text.split("\n");
  let complexity = 1;

  // Count branching statements
  const branching = (text.match(/\b(if|else|switch|case|for|while|catch)\b/g) ?? []).length;
  // Count functions
  const functions = (text.match(/\b(function|=>)\b/g) ?? []).length;
  // Count nesting
  const maxIndent = Math.max(...lines.map((l) => (l.match(/^(\s*)/)?.[1]?.length ?? 0) / 2));

  complexity += branching * 0.5 + functions * 0.3 + maxIndent * 0.2;
  return Math.round(Math.min(100, complexity));
}

function detectAndStorePatterns(ctx: ToolContext, relPath: string, text: string): void {
  if (!ctx.memory) return;

  // React component pattern
  if (/(?:function|const)\s+\w+\s*(?:[:=]\s*(?:React\.)?FC|\([^)]*\)\s*[:=]\s*React\.ReactNode)/.test(text) ||
      /\bexport\s+default\s+(?:function|class)\s+\w+/.test(text) ||
      /\breturn\s*\(\s*</.test(text)) {
    ctx.memory.addPattern({
      name: "React组件",
      description: "React component with JSX",
      files: [relPath],
      frequency: 1,
      example: text.slice(0, 200),
    });
  }

  // Error handling pattern (try/catch)
  if (/\btry\s*\{/.test(text) && /\bcatch\s*\(/.test(text)) {
    ctx.memory.addConvention({
      category: "error-handling",
      description: "使用 try/catch 处理异常",
      confidence: 0.6,
      examples: [relPath],
    });
  }

  // Naming conventions
  if (/\bconst\s+[A-Z][A-Z_0-9]+\s*=/.test(text)) {
    ctx.memory.addConvention({
      category: "naming",
      description: "常量使用 UPPER_SNAKE_CASE",
      confidence: 0.7,
      examples: [relPath],
    });
  }

  // Async/await pattern
  if (/\basync\s+function\b/.test(text) || /\bawait\s+\w+/.test(text)) {
    ctx.memory.addPattern({
      name: "Async/Await",
      description: "异步操作使用 async/await",
      files: [relPath],
      frequency: 1,
      example: text.slice(0, 200),
    });
  }
}


}
*/
