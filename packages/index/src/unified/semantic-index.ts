/**
 * 后置语义通道（代码语义索引的构建侧）。
 *
 * 挂在构建管道之后（adapter.open 的 build 分支 / flushDirty / rebuildAll），
 * 与符号索引同一 SQLite 库、同一进程（index-worker 独占可写连接）。
 * 嵌入器与 vec0 表创建均以端口注入（SemanticEmbedder / ensureVecTable），
 * 本模块不依赖 onnxruntime / sqlite-vec——packages/index 保持零新依赖，
 * CLI 场景无端口即整条通道跳过。
 *
 * 增量策略：files.hash 与 code_chunks_state.file_hash 水位比对，
 * 只重嵌入变更文件；已从 files 表消失的文件的孤儿 chunk 级联清理。
 *
 * chunk 粒度：符号级（qualified_name + signature + doc + 正文摘录，
 * ≤ chunkMaxChars），无符号表行的文件退化为单个文件级 chunk。
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

/** 批量嵌入端口（桌面端由 BgeEmbeddingService 实现，INT8 bge-small，512 维）。 */
export interface SemanticEmbedder {
  embedBatch(texts: string[]): Promise<Array<Float32Array | number[]>>;
}

export interface SemanticIndexOptions {
  embedder: SemanticEmbedder;
  /** 非空文件提交后回调：done 为已提交数，total 为本轮开始时的待处理数。 */
  onProgress?: (done: number, total: number, file: string) => void;
  /** 单文件 chunk 上限，默认 200，最多 512。 */
  maxChunksPerFile?: number;
  /** 嵌入批次大小（跨文件凑批），默认 32，最多 256。 */
  embedBatchSize?: number;
  /** 单 chunk 嵌入文本字符预算，默认 1200，最多 4096。 */
  chunkMaxChars?: number;
  /**
   * 创建 vec0 表（幂等）——调用方须已在本连接注册 sqlite-vec 模块
   * （适配器仅在 vecLoaded 为真时传入）。缺省时仅写 code_chunks meta 与
   * 水位（无向量）：ragSearch 无从命中，消费方回退 FTS。index 包测试
   * 走无 vec 分支（该包不引入 sqlite-vec 依赖）。
   */
  ensureVecTable?: (db: Database.Database) => void;
}

export interface SemanticIndexStats {
  filesEmbedded: number;
  chunksWritten: number;
  chunksSkipped: number;
}

/** bge-small-zh-v1.5 输出维度；vec0 表与此处双重硬编码，端口契约的一部分。 */
export const SEMANTIC_EMBED_DIM = 512;

const DEFAULT_MAX_CHUNKS_PER_FILE = 200;
const DEFAULT_EMBED_BATCH_SIZE = 32;
const DEFAULT_CHUNK_MAX_CHARS = 1200;
const FILE_PAGE_SIZE = 256;
const WINDOW_MAX_CHUNKS = 1024;
const WINDOW_MAX_CHARS = 1024 * 1024;

function boundedSize(value: number | undefined, fallback: number, limit: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, limit)
    : fallback;
}

interface SymbolRow {
  name: string;
  qualified_name: string | null;
  kind: string;
  start_line: number;
  end_line: number;
  signature: string | null;
  doc: string | null;
}

interface Chunk {
  symbol_name: string | null;
  qualified_name: string;
  kind: string;
  start_line: number;
  end_line: number;
  content: string;
}

interface FileRow {
  path: string;
  hash: string;
}

interface PendingFile extends FileRow {
  chunks: Chunk[];
}

const sha256 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

export const toFloat32 = (v: Float32Array | number[]): Float32Array =>
  v instanceof Float32Array ? v : Float32Array.from(v);

// V8 的子串可能引用原始源码；复制裁剪后的文本，且保留 UTF-16 码元。
const copyChunkText = (text: string): string => Buffer.from(text, "utf16le").toString("utf16le");

/**
 * 符号级切片：符号表行范围 + 前缀（限定名/签名/doc）拼出嵌入文本。
 * 无符号表行的文件退化为单个文件级 chunk（MD/JSON/不支持的语言）。
 */
function sliceFileChunks(
  path: string,
  content: string,
  symbols: Iterable<SymbolRow>,
  maxChunks: number,
  maxChars: number,
): Chunk[] {
  const lines = content.split(/\r?\n/);
  const chunks: Chunk[] = [];
  for (const sym of symbols) {

    const start = Math.max(1, Math.floor(sym.start_line) || 1);
    const end = Math.max(start, Math.floor(sym.end_line ?? start));
    const parts = [sym.qualified_name ?? sym.name];
    if (sym.signature) parts.push(sym.signature);
    if (sym.doc) parts.push(sym.doc);
    const prefix = parts.join("\n");
    const bodyBudget = Math.max(0, maxChars - prefix.length - 1);
    let body = "";
    for (let i = start - 1; i < end && i < lines.length && body.length < bodyBudget; i++) {
      if (i > start - 1) body += "\n";
      body += lines[i].slice(0, bodyBudget - body.length);
    }
    const text = body.trim() ? `${prefix}\n${body}` : prefix;
    if (text.trim().length < 8) continue; // 太短无嵌入价值（噪声符号）
    chunks.push({
      symbol_name: sym.name,
      qualified_name: sym.qualified_name ?? sym.name,
      kind: sym.kind,
      start_line: start,
      end_line: end,
      content: copyChunkText(text.slice(0, maxChars)),
    });
    if (chunks.length >= maxChunks) break;
  }
  if (chunks.length === 0 && content.trim().length > 0) {
    chunks.push({
      symbol_name: null,
      qualified_name: path,
      kind: "file",
      start_line: 1,
      end_line: Math.min(lines.length, 400),
      content: copyChunkText(`${path}\n${content.slice(0, maxChars)}`),
    });
  }
  return chunks;
}

/**
 * reconcile 语义索引：分页比对水位 → 有界窗口切片与嵌入 → 逐文件事务写库。
 *
 * 嵌入失败的 chunk 跳过；非空文件的水位与 chunk 同事务提交，读取失败的文件下轮重试。
 */
export async function buildSemanticIndex(
  db: Database.Database,
  root: string,
  opts: SemanticIndexOptions,
): Promise<SemanticIndexStats> {
  const maxChunks = boundedSize(opts.maxChunksPerFile, DEFAULT_MAX_CHUNKS_PER_FILE, 512);
  const batchSize = boundedSize(opts.embedBatchSize, DEFAULT_EMBED_BATCH_SIZE, 256);
  const maxChars = boundedSize(opts.chunkMaxChars, DEFAULT_CHUNK_MAX_CHARS, 4096);
  const withVec = Boolean(opts.ensureVecTable);

  if (opts.ensureVecTable) opts.ensureVecTable(db);

  // 孤儿清理：文件已从 files 表消失（删除/重命名），chunk/vec/水位级联删除。
  // 顺序：先删 vec（子查询还依赖 code_chunks），再删 meta 与水位。
  if (withVec) {
    db.exec(
      `DELETE FROM code_chunks_vec WHERE rowid IN
         (SELECT c.id FROM code_chunks c LEFT JOIN files f ON f.path = c.path WHERE f.id IS NULL)`,
    );
  }
  db.exec(`DELETE FROM code_chunks WHERE path NOT IN (SELECT path FROM files)`);
  db.exec(`DELETE FROM code_chunks_state WHERE path NOT IN (SELECT path FROM files)`);

  const pendingFrom = `FROM files f LEFT JOIN code_chunks_state s ON s.path = f.path
    WHERE (s.path IS NULL OR s.file_hash IS NULL OR s.file_hash != f.hash)`;
  const total = (db.prepare(`SELECT count(*) AS total ${pendingFrom}`).get() as { total: number }).total;
  const stats: SemanticIndexStats = { filesEmbedded: 0, chunksWritten: 0, chunksSkipped: 0 };
  if (total === 0) return stats;

  // 写水位会缩小待处理集合；按路径推进不会像 OFFSET 一样跳过未处理行。
  const firstPage = db.prepare(`SELECT f.path, f.hash ${pendingFrom} ORDER BY f.path LIMIT ?`);
  const nextPage = db.prepare(`SELECT f.path, f.hash ${pendingFrom} AND f.path > ? ORDER BY f.path LIMIT ?`);

  const symbolStmt = db.prepare(
    `SELECT s.name, s.qualified_name, s.kind, s.start_line, s.end_line, s.signature, s.doc
     FROM symbols s JOIN files f ON s.file_id = f.id
     WHERE f.path = ? ORDER BY s.start_line`,
  );

  async function readChunks(file: FileRow): Promise<Chunk[] | null> {
    let content: string;
    try {
      content = await fs.readFile(join(root, file.path), "utf8");
    } catch {
      return null; // 源码已删/不可读：水位不动，下轮 reconcile 重试
    }
    return sliceFileChunks(
      file.path,
      content,
      symbolStmt.iterate(file.path) as Iterable<SymbolRow>,
      maxChunks,
      maxChars,
    );
  }

  // 逐文件事务写库（vec 先插入取隐式 rowid，meta 显式以它为 id 对齐——
  // vec0 不接受显式 rowid 插入（sqlite-vec 0.1.9），与 history_chunks 同方案）。
  const insertChunk = db.prepare(
    `INSERT INTO code_chunks (id, path, symbol_name, qualified_name, kind, start_line, end_line, content, content_hash, file_hash, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertVec = withVec
    ? db.prepare(`INSERT INTO code_chunks_vec(embedding) VALUES (?)`)
    : undefined;
  const deleteFileVec = withVec
    ? db.prepare(`DELETE FROM code_chunks_vec WHERE rowid IN (SELECT id FROM code_chunks WHERE path = ?)`)
    : undefined;
  const deleteFileChunks = db.prepare(`DELETE FROM code_chunks WHERE path = ?`);
  const upsertState = db.prepare(
    `INSERT INTO code_chunks_state (path, file_hash, embedded_at) VALUES (?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET file_hash = excluded.file_hash, embedded_at = excluded.embedded_at`,
  );

  const now = Date.now();
  const writeFile = db.transaction((file: PendingFile, vectors: Array<Float32Array | undefined>, offset: number) => {
    deleteFileVec?.run(file.path);
    deleteFileChunks.run(file.path);
    let written = 0;
    for (const chunk of file.chunks) {
      const vector = vectors[offset++];
      if (!vector) continue; // 嵌入失败/维度不符的 chunk 跳过
      const contentHash = sha256(chunk.content);
      const vecRowid = insertVec ? Number(insertVec.run(vector).lastInsertRowid) : null;
      insertChunk.run(
        vecRowid, // null → AUTOINCREMENT 自动分配（无 vec 分支）
        file.path,
        chunk.symbol_name,
        chunk.qualified_name,
        chunk.kind,
        chunk.start_line,
        chunk.end_line,
        chunk.content,
        contentHash,
        file.hash,
        now,
      );
      written++;
    }
    upsertState.run(file.path, file.hash, now);
    return written;
  });

  async function flushWindow(files: PendingFile[]): Promise<void> {
    const chunks = files.flatMap((file) => file.chunks);
    const vectors = new Array<Float32Array | undefined>(chunks.length);
    for (let i = 0; i < chunks.length; i += batchSize) {
      const batch = chunks.slice(i, i + batchSize);
      let embedded: Awaited<ReturnType<SemanticEmbedder["embedBatch"]>>;
      try {
        embedded = await opts.embedder.embedBatch(batch.map((chunk) => chunk.content));
      } catch (error) {
        console.error(`[semantic-index] embedBatch failed (${files[0].path}, batch at ${i}), skipping:`, error);
        stats.chunksSkipped += batch.length;
        continue;
      }
      for (let j = 0; j < batch.length; j++) {
        const v = embedded[j];
        if (v?.length === SEMANTIC_EMBED_DIM) {
          vectors[i + j] = toFloat32(v);
        } else {
          stats.chunksSkipped++;
        }
      }
    }

    let offset = 0;
    for (const file of files) {
      stats.chunksWritten += writeFile(file, vectors, offset);
      offset += file.chunks.length;
      stats.filesEmbedded++;
      opts.onProgress?.(stats.filesEmbedded, total, file.path);
    }
  }

  let page = firstPage.all(FILE_PAGE_SIZE) as FileRow[];
  while (page.length > 0) {
    const window: PendingFile[] = [];
    let chunkCount = 0;
    let charCount = 0;
    for (const file of page) {
      const chunks = await readChunks(file);
      if (chunks === null) continue;
      if (chunks.length === 0) {
        // 只记水位，不删除旧记录；保持空文件的既有处理方式。
        upsertState.run(file.path, file.hash, now);
        continue;
      }

      const chars = chunks.reduce((sum, chunk) => sum + chunk.content.length, 0);
      if (window.length > 0 && (chunkCount + chunks.length > WINDOW_MAX_CHUNKS || charCount + chars > WINDOW_MAX_CHARS)) {
        await flushWindow(window);
        window.length = 0;
        chunkCount = 0;
        charCount = 0;
      }
      const entry = { ...file, chunks };
      // 超预算的单文件独占窗口，仍以单文件上限约束且只提交一次。
      if (chars > WINDOW_MAX_CHARS) {
        await flushWindow([entry]);
      } else {
        window.push(entry);
        chunkCount += chunks.length;
        charCount += chars;
      }
    }

    if (window.length > 0) await flushWindow(window);
    if (page.length < FILE_PAGE_SIZE) break;
    page = nextPage.all(page[page.length - 1].path, FILE_PAGE_SIZE) as FileRow[];
  }

  return stats;
}
