/**
 * 最终报告统一约束（单一事实来源）。
 *
 * 参考 ZCode 的简明报告契约与固定呈现顺序：结论 → 逐条发现+证据 →
 * 已验证/仅判断 → 未覆盖范围。主循环收尾指令（react-prompt）、强制
 * 报告轮（react-forced-report）、Explore 子代理报告契约与 submit_report
 * 工具描述共用这里的常量，避免多处复制长文本后各自漂移。
 * 本模块为纯常量模块，不 import 任何其它模块。
 */

/** 固定呈现顺序（英文注入点共用；缺项写 "none" 而不是省略）。 */
export const FINAL_REPORT_ORDER_EN =
  "Present the report in this fixed order, four parts (write \"none\" for an empty part, never omit it): " +
  "1) the conclusion — what was done and the outcome (1-3 sentences); " +
  "2) each finding (1-2 sentences) with its evidence (file path:line, or the command and its key output); " +
  "3) which findings were confirmed by a deterministic check (tests/typecheck/command) or an independent subagent, and which are judgment only; " +
  "4) what this run did not cover.";

/** 可读性与诚实性约束（英文）：只写要点，禁止倒原始输出，部分结果如实标注。 */
export const FINAL_REPORT_READABILITY_EN =
  "Essentials only, written for the reader: never paste raw logs, tool output, command echoes, or intermediate reasoning; long evidence is a path:line citation or one key output line, and code excerpts only as the bounded citation evidence a report contract explicitly allows. " +
  "Write in the mandated reply language (default: the user's language — Chinese question → Chinese report); use simple Markdown headings or short lists, no emojis, no deep nesting; keep paths, commands, and identifiers verbatim. " +
  "Unfinished or partial work must be explicitly labeled as partial results; never present incomplete output as a finished conclusion or claim unverified passes.";

/** 完整英文契约：固定顺序 + 可读性/诚实性。 */
export const FINAL_REPORT_CONTRACT_EN = `${FINAL_REPORT_ORDER_EN}\n${FINAL_REPORT_READABILITY_EN}`;

/** 固定顺序 + 可读性/诚实性（中文注入点共用，与英文契约语义等价）。 */
export const FINAL_REPORT_ORDER_ZH =
  "报告按固定顺序四段（缺项写「无」，不得省略）：① 结论（做了什么、结果如何，1-3 句）；② 逐条发现（每条 1-2 句），附证据（路径:行号，或命令及其关键输出）；③ 哪些经确定性检查（测试/类型检查/命令验证）或独立子代理确认、哪些仅是判断；④ 本次未覆盖的内容。" +
  "只写要点、面向用户可读：禁止整段粘贴原始日志、工具输出、命令回显或中间推理；长证据只给路径:行号或一行关键输出，代码摘录仅限报告契约明确允许的带行号短摘录。" +
  "使用系统指定的回复语言（未指定时与用户语言一致）；用简洁 Markdown 小标题或短列表，不用 emoji；路径、命令、字段名保持原样。未完成/部分完成必须显式标注为部分结果，禁止编造未验证的通过结果。";
