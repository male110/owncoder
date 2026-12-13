/**
 * React Loop Termination Logic
 * 
 * Design Philosophy:
 * - Trust the model's judgment by default (minimal nudging)
 * - Clear, explicit termination conditions (no hidden state)
 * - Early exit pattern (check termination first, execute last)
 * - Defense in depth (hard limits as safety nets)
 */

import type { ToolCall } from "@owncoder/llm";
import type { TaskItem } from "../../plans.js";
import { looksLikeContinuationIntent, looksLikeFinalReport } from "./continuation-intent.js";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface LoopState {
  iteration: number;
  totalToolCalls: number;
  totalTokens: number;
  totalCost: number;
  
  // Tool execution tracking
  toolCallHistory: ToolCallRecord[];
  consecutiveTextOnlyTurns: number;
  
  // Task context (optional)
  currentTask?: TaskItem;
  
  // Model response
  lastFinishReason: string | null;
  lastContent: string;
  lastToolCalls: ToolCall[];
  
  // Output similarity tracking (for detecting repeated responses)
  previousContent: string;            // Content from previous iteration
  consecutiveSimilarOutputs: number;  // Count of similar consecutive outputs
  
  // 🔥 NEW: Exploration completion tracking
  explorationSkipCount: number;       // Count of exploration tools skipped
  lastIterationHadExplorationSkip: boolean; // Track if previous turn had skips

  /** 本轮 loop 内因"无进展工具循环"向模型注入提醒的次数（react-termination-check）。 */
  toolLoopNudges?: number;
}

export interface ToolCallRecord {
  name: string;
  arguments: Record<string, unknown>;
  result: string;
  iteration: number;
}

export interface TerminationResult {
  shouldTerminate: true;
  reason: string;
  lastAssistant: string;
  aborted: boolean;
  /** True when termination is caused by a hard limit (iteration/tool/token/cost cap), not natural completion. */
  limitReached?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ContinueResult {
  shouldTerminate: false;
}

export type TerminationCheck = TerminationResult | ContinueResult;

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────

export interface TerminationConfig {
  // Hard limits (safety nets)
  maxIterations: number;              // Default: 39 (vs LangChain 15, your old 200)
  maxTotalToolCalls: number;          // Default: 100
  /** Kept for API compatibility; token and cost budget checks are disabled. */
  maxTokensPerTurn: number;           // Default: Number.MAX_SAFE_INTEGER (effectively unlimited)
  /** Kept for API compatibility; cost is tracked but does not terminate the loop. */
  maxCostPerTurn: number;             // Default: 15.0 USD
  
  // Loop detection
  maxSameToolRepeat: number;          // Default: 2 (same tool + args)
  maxConsecutiveTextOnly: number;     // Default: 2 (model keeps talking without tools)
  
  // 🚀 ADAPTIVE: Dynamic exploration termination (inspired by OpenAI Agents + Anthropic Computer Use)
  explorationTermination: {
    // Base threshold (low-complexity tasks)
    baseSkipThreshold: number;        // Default: 2
    // Task complexity multipliers (auto-detected)
    complexityMultipliers: {
      medium: number;                 // Default: 1.5
      high: number;                   // Default: 2.0
    };
    // Enable semantic similarity check (not just counter)
    enableSemanticCheck: boolean;     // Default: true
    // Similarity threshold for "truly stuck" detection
    semanticSimilarityThreshold: number; // Default: 0.85
    // Enable active reflection prompt
    enableReflectionPrompt: boolean;  // Default: true
    // Progress indicators required before termination
    requireProgressEvidence: boolean; // Default: true
  };
  
  enableOutputSimilarityCheck: boolean; // Default: true (detect repeated outputs)
  
  // Enabled checks
  enableStuckDetection: boolean;      // Default: true
  enableBudgetLimits: boolean;        // Default: true
  enableTaskValidation: boolean;      // Default: true
}

export const DEFAULT_TERMINATION_CONFIG: TerminationConfig = {
  maxIterations: 39,
  maxTotalToolCalls: 100,
  maxTokensPerTurn: Number.MAX_SAFE_INTEGER,
  maxCostPerTurn: 15.0,
  maxSameToolRepeat: 2,                    // Changed: 3 → 2 (detect loops earlier)
  maxConsecutiveTextOnly: 2,
  
  // 🚀 Adaptive exploration termination (world-class defaults)
  explorationTermination: {
    baseSkipThreshold: 2,
    complexityMultipliers: {
      medium: 1.5,
      high: 2.0,
    },
    enableSemanticCheck: true,
    semanticSimilarityThreshold: 0.85,
    enableReflectionPrompt: true,
    requireProgressEvidence: true,
  },
  
  enableStuckDetection: true,
  enableBudgetLimits: true,
  enableTaskValidation: true,
  enableOutputSimilarityCheck: true,       // New: detect repeated model outputs
};

/**
 * Create termination config with defaults
 */
export type TerminationConfigOverrides =
  Partial<Omit<TerminationConfig, "explorationTermination">> & {
    explorationTermination?: Partial<TerminationConfig["explorationTermination"]>;
  };

export function createTerminationConfig(
  overrides: TerminationConfigOverrides = {}
): TerminationConfig {
  const { explorationTermination, ...rest } = overrides;
  return {
    ...DEFAULT_TERMINATION_CONFIG,
    ...rest,
    explorationTermination: {
      ...DEFAULT_TERMINATION_CONFIG.explorationTermination,
      ...explorationTermination,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Core Termination Logic (Single Entry Point)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Check if the loop should terminate.
 * 
 * Order matters:
 * 1. Hard limits (safety nets) - always check first
 * 2. Natural completion (model says "done") - trust the model
 * 3. Stuck detection (loop patterns) - intervention only when necessary
 * 
 * Philosophy: Exit early and explicitly. Every return path is a documented decision.
 */
export function checkTermination(
  state: LoopState,
  config: TerminationConfig = DEFAULT_TERMINATION_CONFIG,
): TerminationCheck {
  
  // ═══════════════════════════════════════════════════════════════════════════
  // Layer 1: Hard Limits (Safety Nets)
  // ═══════════════════════════════════════════════════════════════════════════
  
  // 1.1 Iteration hard cap
  if (state.iteration >= config.maxIterations) {
    return {
      shouldTerminate: true,
      reason: `Reached maximum iterations (${config.maxIterations})`,
      lastAssistant: state.lastContent || synthesizeFallbackResponse(state),
      aborted: false,
      limitReached: true,
      metadata: { iterations: state.iteration },
    };
  }
  
  // 1.2 Tool call hard cap
  if (state.totalToolCalls >= config.maxTotalToolCalls) {
    return {
      shouldTerminate: true,
      reason: `Reached maximum tool calls (${config.maxTotalToolCalls})`,
      lastAssistant: state.lastContent || synthesizeFallbackResponse(state),
      aborted: false,
      limitReached: true,
      metadata: { totalToolCalls: state.totalToolCalls },
    };
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // Layer 2: Loop Detection (Prevent Infinite Loops)
  // ═══════════════════════════════════════════════════════════════════════════

  // 2.1 Tool loop detection (same tool + args + result repeated; at most twice)
  //     → Catches stuck patterns like: read → read → read
  if (config.enableStuckDetection) {
    const loopDetection = detectToolLoop(state.toolCallHistory, config.maxSameToolRepeat);
    if (loopDetection.isLoop) {
      return {
        shouldTerminate: true,
        reason: loopDetection.paginationLoop
          ? `Tool loop detected without progress: ${loopDetection.toolName} paginated the same file ${loopDetection.count} times in tiny consecutive ranges`
          : `Tool loop detected without progress: ${loopDetection.toolName} called ${loopDetection.count} times with the same result`,
        lastAssistant: state.lastContent || synthesizeFallbackResponse(state),
        aborted: true,
        metadata: { loopDetection, noProgress: true },
      };
    }
  }
  
  // An action announcement must not be consumed by output similarity. Keep
  // exploration convergence above intact; this guard only protects the
  // repeated-text termination path.
  if (
    state.lastToolCalls.length === 0 &&
    state.lastContent.trim() &&
    state.consecutiveSimilarOutputs >= 1 &&
    isActionAnnouncement(state.lastContent)
  ) {
    return { shouldTerminate: false };
  }

  // 2.2 Output similarity detection (model keeps saying the same thing)
  //     → Catches stuck patterns like: "I need X" → "I need X" → "I need X"
  //     → consecutiveSimilarOutputs >= 1 means 2 similar outputs detected
  //     → Treat as normal completion: the model has converged on a final answer,
  //       so do NOT surface "Task may be incomplete" / error events.
  if (config.enableOutputSimilarityCheck && state.consecutiveSimilarOutputs >= 1) {
    return {
      shouldTerminate: true,
      reason: `Detected ${state.consecutiveSimilarOutputs + 1} consecutive similar outputs (threshold: 80%)`,
      lastAssistant: state.lastContent || synthesizeFallbackResponse(state),
      aborted: false,
      metadata: {
        consecutiveSimilarOutputs: state.consecutiveSimilarOutputs + 1,
        threshold: OUTPUT_SIMILARITY_THRESHOLD,
        normalCompletion: true,
      },
    };
  }
  
  // 2.3 Adaptive exploration-skip convergence (OpenAI Agents / Anthropic Computer Use)
  //     Counter is the primary signal; complexity scales the threshold.
  //     Semantic similarity is a guard against premature stop.
  const skipThreshold = resolveExplorationSkipThreshold(state, config);
  if (skipThreshold > 0 && state.explorationSkipCount >= skipThreshold) {
    const explorationCfg = config.explorationTermination;
    const complexity = state.currentTask?.estimatedComplexity ?? "low";

    const previous = state.previousContent.trim();
    const current = state.lastContent.trim();
    const similarity = previous && current
      ? calculateSimilarity(state.previousContent, state.lastContent)
      : 1;
    const semanticallyStuck =
      !explorationCfg.enableSemanticCheck ||
      previous.length === 0 ||
      similarity >= explorationCfg.semanticSimilarityThreshold ||
      state.consecutiveSimilarOutputs >= 1;

    if (semanticallyStuck) {
      return {
        shouldTerminate: true,
        reason: `Exploration complete after ${state.explorationSkipCount} skipped exploration calls (threshold: ${skipThreshold})`,
        lastAssistant: state.lastContent || synthesizeFallbackResponse(state),
        // Normal convergence, not an aborted/incomplete task: skipped calls are
        // redundant after exploration is complete and must not surface as errors.
        aborted: false,
        metadata: {
          explorationSkipCount: state.explorationSkipCount,
          threshold: skipThreshold,
          complexity,
          similarity,
          normalCompletion: true,
        },
      };
    }
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // Layer 3: Natural Completion (Trust the Model)
  // ═══════════════════════════════════════════════════════════════════════════
  
  // 3.1 Model returned text + no tool calls + finish_reason=stop → NORMAL exit.
  //     Unmet information needs no longer veto completion (that continue was removed).
  if (
    state.lastFinishReason === "stop" &&
    state.lastToolCalls.length === 0 &&
    state.lastContent.trim()
  ) {
    // 3.1a 行动宣言不是最终报告（“现在跑测试……”）→ 继续循环。
    // 否则 react.ts 注入的纯文本 nudge 会在下一次迭代开头被这里提前截杀，
    // 模型永远看不到 nudge，任务停在“宣布了下一步”而不是“做完了”。
    if (isActionAnnouncement(state.lastContent)) {
      return { shouldTerminate: false };
    }
    return {
      shouldTerminate: true,
      reason: "Natural completion (model returned final response)",
      lastAssistant: state.lastContent,
      aborted: false,
    };
  }
  
  // 3.2 Model returned text without tools for N consecutive turns
  //     → After 2 consecutive text-only turns, treat as complete.
  if (
    state.lastToolCalls.length === 0 &&
    state.lastContent.trim() &&
    state.consecutiveTextOnlyTurns >= config.maxConsecutiveTextOnly
  ) {
    // 行动宣言不算“只说不做”的结束意图：继续给模型执行机会，
    // 由 react.ts 的 nudge 预算（maxPostToolTextNudges）与 Layer 1/2 硬上限兜底。
    if (isActionAnnouncement(state.lastContent)) {
      return { shouldTerminate: false };
    }
    return {
      shouldTerminate: true,
      reason: `Model produced ${state.consecutiveTextOnlyTurns} consecutive text-only responses`,
      lastAssistant: state.lastContent,
      aborted: false,
      metadata: { consecutiveTextOnlyTurns: state.consecutiveTextOnlyTurns },
    };
  }
  
  // ═══════════════════════════════════════════════════════════════════════════
  // Default: Continue
  // ═══════════════════════════════════════════════════════════════════════════
  
  return { shouldTerminate: false };
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const OUTPUT_SIMILARITY_THRESHOLD = 0.8;       // 80% word overlap = similar
const OUTPUT_SIMILARITY_RESET_THRESHOLD = 0.5; // 50% word overlap = reset counter
const HASH_SHIFT_BITS = 5;                     // String hash shift amount

// ─────────────────────────────────────────────────────────────────────────────
// Helper Functions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Detect if the agent is stuck in a tool call loop.
 * 
 * Pattern: same tool + same arguments called repeatedly within a short window.
 * 
 * @param history - Tool call history
 * @param maxRepeat - Max identical (tool + args + result) calls allowed (e.g. 2 → 3rd call is a loop)
 * @returns Detection result with loop status, tool name, and call count
 */
function resolveExplorationSkipThreshold(
  state: LoopState,
  config: TerminationConfig,
): number {
  const { baseSkipThreshold, complexityMultipliers } = config.explorationTermination;
  if (baseSkipThreshold <= 0) return 0;

  const complexity = state.currentTask?.estimatedComplexity ?? "low";
  const factor =
    complexity === "high"
      ? complexityMultipliers.high
      : complexity === "medium"
        ? complexityMultipliers.medium
        : 1;

  return Math.max(1, Math.round(baseSkipThreshold * factor));
}

/**
 * 行动宣言（“现在跑测试……”/“Let me verify…”）：表达了继续行动的意图且不是
 * 报告式收尾。这种文本被当成最终报告落库就是“循环提前终止”bug。
 */
function isActionAnnouncement(text: string): boolean {
  return looksLikeContinuationIntent(text) && !looksLikeFinalReport(text);
}

function detectToolLoop(
  history: ToolCallRecord[],
  maxRepeat: number,
): { isLoop: boolean; toolName?: string; count?: number; paginationLoop?: boolean } {
  // Six consecutive tiny reads of contiguous ranges in one file indicate stalled pagination.
  const tinyReads = history.slice(-6);
  if (tinyReads.length === 6) {
    const ranges = tinyReads.map((call) => {
      const { file_path, offset, limit } = call.arguments;
      if (call.name !== "read_file" || typeof file_path !== "string" || !file_path.trim() ||
          !Number.isSafeInteger(offset) || (offset as number) < 0 ||
          !Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 20) return null;
      return { path: file_path.replace(/\\/g, "/"), offset: offset as number, limit: limit as number };
    });
    if (ranges.every((range) => range !== null) && ranges.slice(1).every((range, i) =>
      range!.path === ranges[0]!.path && range!.offset === ranges[i]!.offset + ranges[i]!.limit
    )) {
      return { isLoop: true, toolName: "read_file", count: tinyReads.length, paginationLoop: true };
    }
  }

  // Need at least maxRepeat + 1 calls to detect a loop
  // E.g., maxRepeat=2 requires 3 calls (first + 2 repeats)
  const minCallsForDetection = maxRepeat + 1;

  if (history.length < minCallsForDetection) {
    return { isLoop: false };
  }

  // 检查最近的 minCallsForDetection 次调用是否**连续相同**
  // 只有连续的重复才算循环，中间有其他操作打断则不算
  const recentCalls = history.slice(-minCallsForDetection);

  // 计算第一个调用的指纹
  const firstFp = toolCallFingerprint(
    recentCalls[0].name,
    recentCalls[0].arguments,
    recentCalls[0].result
  );

  // 检查后续所有调用是否都与第一个相同
  let allSame = true;
  for (let i = 1; i < recentCalls.length; i++) {
    const currentFp = toolCallFingerprint(
      recentCalls[i].name,
      recentCalls[i].arguments,
      recentCalls[i].result
    );

    if (currentFp !== firstFp) {
      // 发现不同的调用，说明不是连续重复
      allSame = false;
      break;
    }
  }

  if (allSame) {
    // 所有调用都相同，确认为循环
    const [toolName] = firstFp.split("::");
    return { isLoop: true, toolName, count: minCallsForDetection };
  }

  // 扁平逐调用检测未命中：多工具批次盲区。
  // 一次 LLM 请求可能返回多个不同工具调用（如 read a + read b 一批），
  // 扁平序列退化为 a,b,a,b,…，单调用级比较永远凑不齐连续相同指纹。
  // 这里按 ToolCallRecord.iteration（记录于 updateStateAfterTools）把历史
  // 分成迭代批次，若最近 maxRepeat+1 个非空批次的调用序列完全相同，同样判定为循环。
  const batchLoop = detectBatchToolLoop(history, maxRepeat);
  if (batchLoop) {
    return batchLoop;
  }

  return { isLoop: false };
}

/**
 * 批次级循环检测：按 iteration 把 toolCallHistory 分组，比较最近
 * maxRepeat + 1 个非空批次的指纹序列是否完全相同。
 *
 * 批次内顺序敏感（与单调用级检测一致：同一批工具调用的执行顺序也是
 * 可观察行为的一部分），因此用有序指纹列表而非多重集比较。
 */
function detectBatchToolLoop(
  history: ToolCallRecord[],
  maxRepeat: number,
): { isLoop: true; toolName: string; count: number } | null {
  const minBatchesForDetection = maxRepeat + 1;

  // 按 iteration 分组，保留迭代顺序（iteration 单调递增，直接按出现顺序收集）
  const batches: ToolCallRecord[][] = [];
  let currentIteration: number | null = null;
  let currentBatch: ToolCallRecord[] = [];

  for (const record of history) {
    if (currentIteration === null || record.iteration !== currentIteration) {
      if (currentBatch.length > 0) {
        batches.push(currentBatch);
      }
      currentBatch = [record];
      currentIteration = record.iteration;
    } else {
      currentBatch.push(record);
    }
  }
  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  if (batches.length < minBatchesForDetection) {
    return null;
  }

  const recentBatches = batches.slice(-minBatchesForDetection);
  // 空批次不会进入 batches，但批次大小不同直接视为不循环
  const referenceFps = recentBatches[0].map((r) =>
    toolCallFingerprint(r.name, r.arguments, r.result)
  );

  for (let i = 1; i < recentBatches.length; i++) {
    const batchFps = recentBatches[i].map((r) =>
      toolCallFingerprint(r.name, r.arguments, r.result)
    );
    if (batchFps.length !== referenceFps.length) {
      return null;
    }
    for (let j = 0; j < referenceFps.length; j++) {
      if (batchFps[j] !== referenceFps[j]) {
        return null;
      }
    }
  }

  // 批次完全相同：以批次中第一个调用的工具名作为代表
  const [toolName] = referenceFps[0].split("::");
  return { isLoop: true, toolName, count: minBatchesForDetection };
}

/** CJK Unified Ideographs — used to detect runs that whitespace tokenization cannot split. */
const HAS_CJK = /[\u3400-\u9fff]/;
const CJK_ONLY = /^[\u3400-\u9fff]+$/;

/**
 * Tokenize for Jaccard similarity.
 *
 * Latin text keeps the historical whitespace split so English 0.8 / 0.5
 * thresholds stay unchanged. CJK runs have no spaces, so they are expanded
 * into overlapping character bigrams (unigram if a run is a single ideograph).
 */
function tokenizeForSimilarity(text: string): Set<string> {
  const tokens = new Set<string>();
  const words = text.toLowerCase().split(/\s+/).filter((w) => w.length > 0);

  const hasWhitespace = /\s/.test(text);
  for (const word of words) {
    // Some model outputs contain CJK text without CJK code points (for
    // example, UTF-8 mojibake). Character bigrams preserve useful overlap for
    // those reports while leaving normal whitespace-tokenized English intact.
    if (!HAS_CJK.test(word)) {
      if (!hasWhitespace && word.length > 1) {
        for (let i = 0; i < word.length - 1; i++) {
          tokens.add(word.slice(i, i + 2));
        }
      } else {
        tokens.add(word);
      }
      continue;
    }

    const pieces = word.split(/([\u3400-\u9fff]+)/);
    for (const piece of pieces) {
      if (!piece) continue;
      if (CJK_ONLY.test(piece)) {
        if (piece.length === 1) {
          tokens.add(piece);
        } else {
          for (let i = 0; i < piece.length - 1; i++) {
            tokens.add(piece.slice(i, i + 2));
          }
        }
      } else {
        tokens.add(piece);
      }
    }
  }

  return tokens;
}

/**
 * Calculate semantic similarity between two strings.
 * 
 * Uses Jaccard similarity on token sets:
 * - Similarity = |A ∩ B| / |A ∪ B|
 * - Returns 0.0-1.0 (higher = more similar)
 * 
 * Optimizations:
 * - Fast path for empty or very different length texts
 * - Direct set operations without intermediate arrays
 * - Single-pass normalization
 */
function calculateSimilarity(text1: string, text2: string): number {
  // Fast path: both empty → 100% similar
  if (text1.length === 0 && text2.length === 0) {
    return 1.0;
  }
  
  // Fast path: one empty → 0% similar
  if (text1.length === 0 || text2.length === 0) {
    return 0;
  }
  
  // Fast path: length differs by > 50% → likely very different
  const maxLen = Math.max(text1.length, text2.length);
  const minLen = Math.min(text1.length, text2.length);
  if ((maxLen - minLen) / maxLen > 0.5) {
    return 0;
  }
  
  const words1 = tokenizeForSimilarity(text1);
  const words2 = tokenizeForSimilarity(text2);
  
  // Both normalized to empty → 100% similar
  if (words1.size === 0 && words2.size === 0) {
    return 1.0;
  }
  
  // One normalized to empty → 0% similar
  if (words1.size === 0 || words2.size === 0) {
    return 0;
  }
  
  // Calculate intersection size without creating intermediate array
  let intersectionSize = 0;
  for (const word of words1) {
    if (words2.has(word)) {
      intersectionSize++;
    }
  }
  
  // Union size = |A| + |B| - |A ∩ B|
  const unionSize = words1.size + words2.size - intersectionSize;
  
  const jaccardSimilarity = intersectionSize / unionSize;
  if (HAS_CJK.test(text1) && HAS_CJK.test(text2)) {
    return Math.max(jaccardSimilarity, characterEditSimilarity(text1, text2));
  }
  return jaccardSimilarity;
}

function characterEditSimilarity(text1: string, text2: string): number {
  const shorter = text1.length <= text2.length ? text1 : text2;
  const longer = text1.length <= text2.length ? text2 : text1;
  let previous = Array.from({ length: shorter.length + 1 }, (_, i) => i);

  for (let j = 1; j <= longer.length; j++) {
    const current = [j];
    for (let i = 1; i <= shorter.length; i++) {
      current[i] = longer[j - 1] === shorter[i - 1]
        ? previous[i - 1]
        : Math.min(previous[i - 1], previous[i], current[i - 1]) + 1;
    }
    previous = current;
  }

  return 1 - previous[shorter.length] / longer.length;
}

/**
 * Generate a fingerprint for a tool call: tool_name::args_hash
 */
function toolCallFingerprint(name: string, args: Record<string, unknown>, result?: string): string {
  // Include the observed result so repeated identical requests that produce new
  // content (for example pagination or a changed file version) are progress.
  const normalized = normalizeArgs(args);
  const argsJson = JSON.stringify(normalized, Object.keys(normalized).sort());
  return `${name}::${simpleHash(argsJson)}::${simpleHash(result ?? "")}`;
}

/**
 * Normalize tool arguments to avoid false loop detection.
 * 
 * Normalization rules:
 * - path: lowercase + remove trailing slashes
 * - query/pattern: lowercase + trim (case-insensitive search)
 * - numbers: preserve integers, round floats to 3 decimals
 * - other: keep as-is
 * 
 * Examples:
 * - { file_path: "src/foo.ts", offset: 0 } → { file_path: "src/foo.ts", offset: 0 }
 * - { file_path: "src/foo.ts", offset: 1 } → different (legitimate pagination)
 * - { query: "Auth" } vs { query: "auth" } → same (case-insensitive)
 */
function normalizeArgs(args: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  
  for (const [key, value] of Object.entries(args)) {
    if (value === null || value === undefined) continue;
    
    // Normalize paths (case-insensitive, remove trailing slashes)
    if ((key === "path" || key === "file_path") && typeof value === "string") {
      normalized[key] = value.toLowerCase().replace(/[\/\\]+$/, "");
      continue;
    }
    
    // Normalize query strings (case-insensitive search)
    if ((key === "query" || key === "pattern") && typeof value === "string") {
      normalized[key] = value.toLowerCase().trim();
      continue;
    }
    
    // Normalize numbers (remove floating point noise)
    if (typeof value === "number") {
      normalized[key] = Number.isInteger(value) 
        ? value 
        : Math.round(value * 1000) / 1000;
      continue;
    }
    
    // Keep other values as-is
    normalized[key] = value;
  }
  
  return normalized;
}

/**
 * Simple string hash for fingerprinting (non-cryptographic).
 * Uses djb2 algorithm variant.
 */
function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << HASH_SHIFT_BITS) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return hash.toString(36);
}

/**
 * Synthesize a fallback response when the model didn't produce text.
 * 
 * Use this as a last resort when terminating without model output.
 */
function synthesizeFallbackResponse(state: LoopState): string {
  if (state.toolCallHistory.length === 0) {
    return "Task started but no actions were taken.";
  }
  
  const lastTool = state.toolCallHistory[state.toolCallHistory.length - 1];
  if (!lastTool) {
    return "Task completed.";
  }
  
  // Summarize based on last tool call
  if (lastTool.name === "report_blocker") {
    return lastTool.result;
  }
  
  if (["write_file", "apply_patch"].includes(lastTool.name)) {
    return `Completed file operations. Last action: ${lastTool.name}.`;
  }
  
  return `Task reached iteration limit after ${state.iteration} steps. Last tool: ${lastTool.name}.`;
}

// ─────────────────────────────────────────────────────────────────────────────
// State Tracking Utilities
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Create initial loop state.
 */
export function createLoopState(currentTask?: TaskItem): LoopState {
  return {
    iteration: 0,
    totalToolCalls: 0,
    totalTokens: 0,
    totalCost: 0,
    toolCallHistory: [],
    consecutiveTextOnlyTurns: 0,
    currentTask,
    lastFinishReason: null,
    lastContent: "",
    lastToolCalls: [],
    previousContent: "",
    consecutiveSimilarOutputs: 0,
    explorationSkipCount: 0,           // 🔥 NEW
    lastIterationHadExplorationSkip: false, // 🔥 NEW
  };
}

/**
 * Clear per-task convergence signals when advancing to the next task.
 * Similarity / text-only / natural-stop / exploration-skip state must not
 * carry across tasks, or the next task would be treated as already finished.
 */
export function resetOutputTrackingForNewTask(state: LoopState): void {
  state.consecutiveSimilarOutputs = 0;
  state.consecutiveTextOnlyTurns = 0;
  state.previousContent = "";
  state.lastContent = "";
  state.lastFinishReason = null;
  state.lastToolCalls = [];
  state.explorationSkipCount = 0;
  state.lastIterationHadExplorationSkip = false;
  // 重置迭代计数器：每个子任务独立享有完整的 maxIterations 预算，
  // 而不是在多个子任务之间平分。
  state.iteration = 0;
}

/**
 * Update state after a model response.
 */
export function updateStateAfterResponse(
  state: LoopState,
  response: {
    content: string;
    toolCalls: ToolCall[];
    finishReason: string | null;
    tokens: number;
    cost: number;
  }
): void {
  state.iteration += 1;
  
  // Track output similarity before updating content
  const hasCurrentContent = response.content.trim().length > 0;
  // lastContent is the immediately preceding response. previousContent is
  // retained for history/debugging and is one additional turn behind.
  const hasPreviousContent = state.lastContent.trim().length > 0;
  
  // Only perform similarity check for pure text output (no tool calls)
  const hasToolCalls = response.toolCalls && response.toolCalls.length > 0;
  
  if (!hasToolCalls) {
    if (hasCurrentContent && hasPreviousContent) {
      const similarity = calculateSimilarity(state.lastContent, response.content);
      
      if (similarity >= OUTPUT_SIMILARITY_THRESHOLD) {
        // High similarity (>= 80%) → increment counter
        state.consecutiveSimilarOutputs += 1;
      } else if (similarity < OUTPUT_SIMILARITY_RESET_THRESHOLD) {
        // Low similarity (< 50%) → reset counter
        state.consecutiveSimilarOutputs = 0;
      }
      // else: Medium similarity (50-80%) → keep counter unchanged (transition content)
    } else if (hasCurrentContent || hasPreviousContent) {
      // One side empty, other non-empty → reset
      state.consecutiveSimilarOutputs = 0;
    }
    // else: both empty → keep counter unchanged (consecutive empty responses)
  }
  
  // Move current content to previous before updating
  state.previousContent = state.lastContent;
  
  state.lastFinishReason = response.finishReason;
  state.lastContent = response.content;
  state.lastToolCalls = response.toolCalls;
  state.totalTokens += response.tokens;
  state.totalCost += response.cost;
  
  // Track consecutive text-only turns
  if (response.toolCalls.length === 0 && response.content.trim()) {
    state.consecutiveTextOnlyTurns += 1;
  } else {
    state.consecutiveTextOnlyTurns = 0;
  }
}

/**
 * Update state after tool execution.
 */
export function updateStateAfterTools(
  state: LoopState,
  results: Array<{ name: string; arguments: Record<string, unknown>; result: string }>
): void {
  state.totalToolCalls += results.length;
  
  for (const { name, arguments: args, result } of results) {
    state.toolCallHistory.push({
      name,
      arguments: args,
      result,
      iteration: state.iteration,
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Exports
// ─────────────────────────────────────────────────────────────────────────────

export {
  type TaskItem,
  type TaskEvidence,
} from "../../plans.js";
