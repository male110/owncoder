/**
 * 最终报告统一约束（单一事实来源）。
 *
 * 主循环收尾指令（react-prompt）、强制报告轮（react-forced-report）、
 * Explore 子代理报告契约与 submit_report 工具描述共用这里的常量，
 * 避免多处复制长文本后各自漂移。
 * 本模块为纯常量模块，不 import 任何其它模块。
 */

/** 唯一英文报告契约；与中文契约语义等价，修改时需人工同步。 */
export const FINAL_REPORT_CONTRACT_EN =
  "Reports are for people to read. Make the result clear at a glance. Tell the user the outcome in concise, plain language. " +

  "Format the reply as Markdown. " +
  "Reply in the language specified by the system, or use the user's language if none is specified. Never claim that something passed unless it was verified.";

/**
 * 回复长度约束（主循环专用）。
 * 代码中没有“写作任务”的分类信号，例外只能靠条件句表达；
 * Explore 子代理自带报告契约，不拼入此段。
 */
export const RESPONSE_LENGTH_EN =
  "## Response length\n" +
  "Keep replies short unless the task is a writing task (articles, documentation, copywriting, long-form content). " +
  "For all other tasks: lead with the conclusion, then only what the user needs to act; " +
  "omit restating the question, background, and step-by-step narration. " +
  "For writing tasks: deliver the full content the task requires; this length limit does not apply.";

/** 中文报告契约；与唯一英文契约语义等价，修改时需人工同步。 */
export const FINAL_REPORT_ORDER_ZH =
  "报告是给人看的，要让人一眼看懂，看明白。用简洁明了的文字告诉用户结果。" +

  "回复使用 Markdown 格式。" +
  "使用系统指定的回复语言（未指定时与用户语言一致）；禁止编造未验证的通过结果。";
