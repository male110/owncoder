import type { ChatMessage } from "@owncoder/llm";
import type { TaskFailureKind } from "../../plans.ts";

/** One completed/failed task's report, kept across task switches. */
export interface TaskReport {
  taskId: string;
  /** 该任务的执行指引（接力包中用于标识上游任务，不向模型暴露任务编号）。 */
  executionGuidance: string;
  status: "completed" | "failed";
  /** status 为 failed 时的失败类别（仅用于汇总标注；任何失败都不阻断后继任务）。 */
  failureKind?: TaskFailureKind;
  /**
   * 改动已落盘但验证/测试未通过：任务按 completed 记账，此处保留未通过的类别，
   * 供最终汇报标注为「需修复」的警告，而不是失败。
   */
  verificationWarning?: TaskFailureKind;
  /**
   * 验证/测试失败先归因再定状态：regression=失败涉及本任务改动文件（任务内
   * 继续修复的信号）；unrelated=既有/基线失败；unknown=无法确证（按无关处理
   * 并标注不确定性）。unrelated/unknown 只作为证据记录，不判任务失败。
   */
  failureAttribution?: FailureAttribution;
  /** Full assistant report text for this task (not truncated). */
  report: string;
}

/** 失败归因：与本轮（本任务）改动的相关性，仅用于证据记录与汇总标注。 */
export type FailureAttribution = "regression" | "unrelated" | "unknown";

/**
 * Truncate `messages` back to the stable prefix captured at ReAct loop start
 * (system / context / decompose / user). Drops the previous task's assistant
 * turns and tool results so the next task starts with an isolated context.
 */
export function isolateMessagesForNextTask(
  messages: ChatMessage[],
  prefixLen: number,
): void {
  const keep = Math.max(0, Math.min(prefixLen, messages.length));
  messages.splice(keep);
}

/** 去掉报告内重复段落后的正文。 */
function dedupeParagraphs(report: string): string {
  const paragraphs = report
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  return [...new Set(paragraphs)].join("\n\n");
}

/**
 * Compose the final user-visible report.
 * 全部成功时只保留最后一条结论（不逐任务铺开）；存在失败/待修复任务时
 * 逐任务保留并附一行简短标注，避免把失败静默吞掉。
 */
export function formatFinalTaskReports(reports: readonly TaskReport[]): string {
  const latestByTask = new Map<string, TaskReport>();
  for (const report of reports) latestByTask.set(report.taskId, report);
  const retained = [...latestByTask.values()];

  const hasIssues = retained.some((report) => report.status === "failed" || report.verificationWarning);
  if (!hasIssues) {
    const last = retained[retained.length - 1];
    return last ? dedupeParagraphs(last.report) : "";
  }

  const seenReports = new Set<string>();
  const finalReports: string[] = [];
  for (const report of retained) {
    // 存在失败/待修复任务时，成功任务的报告不再逐条铺开（完成进度由警告汇总给出）。
    const isIssue = report.status === "failed" || Boolean(report.verificationWarning);
    if (!isIssue) continue;
    const text = dedupeParagraphs(report.report);
    const key = text.replace(/\s+/g, " ").trim();
    // 失败但已放行后继：如实标注，避免最终汇报把它读成成功。
    // 已落盘但验证未通过：任务算完成，只标注需要修复的警告。
    const failureNote = report.status === "failed"
      ? (report.failureKind === "verification" ? "（验证未通过）" : "（任务失败）")
      : report.verificationWarning
        ? "（验证未通过，待修复）"
        : "";
    if (!key) {
      if (failureNote && !seenReports.has(failureNote)) {
        seenReports.add(failureNote);
        finalReports.push(failureNote);
      }
      continue;
    }
    if (seenReports.has(key)) continue;
    seenReports.add(key);
    finalReports.push(failureNote ? `${failureNote} ${text}` : text);
  }
  return finalReports.join("\n\n");
}

/**
 * 否定语境窗口：先剔除 "no error found" / "未发现 error" / "without any
 * failure" 这类**提及**错误而非报告失败的片段，再匹配失败信号——
 * 仅出现错误名词不应把任务判负。
 */
const NEGATED_MENTION =
  /(?:\b(?:no|none|without|never|didn'?t|did\s+not|doesn'?t|does\s+not|isn'?t|is\s+not|was\s+not|cannot\s+find|cannot\s+locate)\b|未|没有|无)[\s\w\p{Script=Han}-]{0,16}?(?:\b(?:error|errors|failure|failures|failed|incomplete|unable|block|blocks|blocked)\b|失败)/giu;

// 计数、配额说明里的“失败”描述的是规则，不是当前任务的结果。
const FAILURE_ACCOUNTING_MENTION =
  /(?:失败(?:的(?:尝试|调用|请求|操作))?\s*(?:(?:也|均|仍|都|一并)\s*)?(?:计入|计数|计为|计作|算入|纳入|占用)|\b(?:failed\s+(?:attempts?|calls?|requests?|operations?)|failures?)\s+(?:(?:are|also|still|all)\s+)*(?:count(?:s|ed)?|included)\b)/giu;

/**
 * 基线/既有失败的提及：报告说明失败用例在改动前就存在（与基线一致、
 * 断言旧行为的既有用例、pre-existing/baseline failures），描述的是历史
 * 状态而非本任务的结论，先剔除再匹配失败信号。
 */
const PREEXISTING_FAILURE_MENTION =
  /(?:(?:\d+\s*(?:个|项|条)\s*)?(?:既有|原有|存量|历史|先前|此前|基线)(?:的)?\s*失败(?:的)?(?:测试|用例|断言)?|失败(?:的)?(?:测试|用例|断言)?[^。\n]{0,24}?(?:与|和|同)[^。\n]{0,20}?基线(?:保持)?(?:一致|相同|持平)|失败(?:的)?(?:测试|用例|断言)?(?:均|都|全)?(?:为|是)[^。\n]{0,24}?(?:旧|既有|原有|历史|基线)[^。\n]{0,20}|\b\d+\s+(?:tests?\s+)?failed\b[^.\n]{0,40}?\b(?:pre-?existing|baseline)\b|\b(?:pre-?existing|baseline|existing|prior|previous)\s+(?:\d+\s+)?(?:test\s+)?failures?\b|\b(?:\d+\s+)?(?:test\s+)?failures?\s*(?:are\s+|were\s+)?[,，]?\s*(?:consistent\s+with|unchanged\s+from|(?:the\s+)?same\s+as)\s+(?:the\s+)?baseline\b)/giu;

/** 报告正文的失败信号（中英双语）。 */
const FAILURE_SIGNAL =
  /\b(?:failed|failure|unable\s+to|cannot|could\s+not|can'?t|not\s+possible|blocked|incomplete)\b|失败|无法|未能|未完成|不能完成|做不了|无法继续/i;

/**
 * 判定任务的终态报告是否给出失败结论。
 *
 * 只在**剔除否定语境**之后匹配失败信号：报告里写 "验证通过，未发现 error"
 * 或 "no failure was observed" 是完成，写 "failed to fix" / "无法继续" 才是
 * 失败。中英文报告都覆盖。
 */
export function isFailureReport(content: string): boolean {
  const verdict = content
    .replace(FAILURE_ACCOUNTING_MENTION, " ")
    .replace(PREEXISTING_FAILURE_MENTION, " ")
    .replace(NEGATED_MENTION, " ");
  return FAILURE_SIGNAL.test(verdict);
}

/** 验证/测试未通过的信号（中英双语）：测试、用例、断言、typecheck、lint、类型检查等失败。 */
const VERIFICATION_FAILURE_SIGNAL =
  /(?:测试|用例|断言|验证|校验|检查|验收|类型检查|编译|构建|lint|typecheck|tests?|checks?)[\w\s\p{Script=Han}-]{0,12}?(?:失败|未通过|没有通过|不通过|报错|出错)|(?:类型|编译|语法)错误|测试没过|\btypecheck\b|\b(?:tests?|checks?|assertions?|lint|typecheck|build|verification)\s+(?:[\w-]+\s+){0,3}?(?:failed|failing|failure|failures|errors?|did\s+not\s+pass|don'?t\s+pass)\b|\bfailing\s+tests?\b|\b(?:test|type|compile|compilation|syntax|lint)\s+errors?\b|\btests?\s+(?:are\s+)?failing\b|\b\d+\s+failed\b/iu;

/** 实现/推进本身失败的信号：出现时优先于验证信号，归为 implementation（仅影响汇总标注）。 */
const IMPLEMENTATION_FAILURE_SIGNAL =
  /无法(?:完成|实现|继续|执行|修改|修复|落实|产出)|未能(?:完成|实现|继续|执行|修改|修复|落实|产出)|不能完成|做不了|未完成|\b(?:cannot|could\s+not|can'?t|unable\s+to)\s+(?:implement|complete|finish|fix|resolve|proceed|continue|modify|apply|make|deliver|accomplish)\b|\bblocked\b|\bincomplete\b/i;

/**
 * 引用语境：报告里用「」『』“”‘’ 引述的旧报错文案、需求原文或用户消息，
 * 描述的是**别处**的失败，不是本任务的结论。分类时先剔除，避免正常回答
 * 因为复述了一句「任务清单未完成」就被误判成失败。
 */
const QUOTED_MENTION = /「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’/gu;

/**
 * 对失败报告做分类：仅验证/测试未通过 → 'verification'；其它（无法完成、被阻塞、
 * 仅泛泛提到失败）→ 'implementation'；不是失败报告 → undefined。
 *
 * 拿不准时保守归为 implementation。类别只影响汇总标注，不再阻断后继任务。
 * isFailureReport 的判定不受影响——引述内容只影响失败类别，不会把失败报告洗成成功。
 */
export function classifyFailureReport(content: string): TaskFailureKind | undefined {
  if (!isFailureReport(content)) return undefined;
  const verdict = content
    .replace(QUOTED_MENTION, " ")
    .replace(FAILURE_ACCOUNTING_MENTION, " ")
    .replace(PREEXISTING_FAILURE_MENTION, " ")
    .replace(NEGATED_MENTION, " ");
  // 剔除引述/计数/基线/否定语境后已无失败信号：失败字样全部来自别处的
  // 提及，本任务并未报告失败，不判负。
  if (!FAILURE_SIGNAL.test(verdict)) return undefined;
  if (IMPLEMENTATION_FAILURE_SIGNAL.test(verdict)) return "implementation";
  return VERIFICATION_FAILURE_SIGNAL.test(verdict) ? "verification" : "implementation";
}

/**
 * 对验证/测试失败做归因：失败用例所属文件是否与本任务改动文件集合相交。
 *
 * - 报告文本明确说明失败与基线一致/既有失败 → 'unrelated'（PREEXISTING_
 *   FAILURE_MENTION 命中即视为报告自证既有失败）；
 * - 失败用例文件路径与本任务改动文件（touchedPaths）相交 → 'regression'；
 * - 其余无法确证 → 'unknown'（按无关处理，显式标注不确定性，不判失败）。
 *
 * 归因只决定证据记录与汇总标注：unrelated/unknown 不判任务失败，也不因
 * dependsOn 级联阻塞下游；regression 是同一实施任务内部继续修复的信号。
 */
export function attributeVerificationFailure(
  report: string,
  touchedPaths: readonly string[],
): FailureAttribution {
  // /g 正则的 lastIndex 有状态，先复位再测试，避免跨调用误判。
  PREEXISTING_FAILURE_MENTION.lastIndex = 0;
  const preexisting = PREEXISTING_FAILURE_MENTION.test(report);
  PREEXISTING_FAILURE_MENTION.lastIndex = 0;
  if (preexisting) return "unrelated";
  if (touchedPaths.length === 0) return "unknown";
  const touched = new Set(touchedPaths.map((p) => p.replace(/\\/g, "/")));
  const mentionsTouched = [...touched].some((p) => report.includes(p));
  if (mentionsTouched) return "regression";
  return "unknown";
}

/** 从失败报告中摘录首个含失败信号的片段，作为汇总文案里的简短失败原因。 */
export function failureReasonExcerpt(report: string): string {
  const segments = report
    .split(/\n+|(?<=[。；;!?！？])/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const hit = segments.find((segment) => isFailureReport(segment)) ?? report.trim();
  const flat = hit.replace(/\s+/g, " ").trim();
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
}
