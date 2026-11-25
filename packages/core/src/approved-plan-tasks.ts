import type { TaskItem } from "./plans.ts";

/**
 * 获批方案的执行条目。
 *
 * Planner 的产物是面向复杂修改的**自由格式方案**，不是任务清单：整份方案
 * 原样作为一个可执行条目交给执行器，编号步骤只是方案正文的一部分。这里
 * 不做章节/字段结构校验，也不按编号步骤拆成 task_2、task_3…，任何非空
 * 方案都不会因结构规则被拒绝（空计划由调用方的非空校验负责）。
 */

/** 显式声明的验证命令行，如 `验证命令: pnpm test`；仅尽力提取，不做校验。 */
const commandField = /^\s*(?:[-*+]\s+)?(?:验证命令|verification\s*commands?)\s*[:：]\s*(.*)$/i;
const none = /^(?:无|none|nil|n\/a|-)$/i;
const placeholder = /^(?:\.{3,}|…+|待定|待补充|略|todo|tbd)[。.!！]?$/i;

/** 代码围栏覆盖的行号集合：围栏内的示例文本不参与字段识别。 */
function findFences(lines: string[]): Set<number> {
  const inFence = new Set<number>();
  let fence: string | undefined;
  lines.forEach((line, index) => {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      inFence.add(index);
      if (mark?.[1]?.startsWith(fence) && !mark[2]?.trim()) fence = undefined;
    } else if (mark) {
      inFence.add(index);
      fence = mark[1];
    }
  });
  return inFence;
}

/** 尽力提取方案里显式写出的验证命令；提取不到就返回空数组，绝不抛错。 */
function readVerificationCommands(content: string): string[] {
  const lines = content.split(/\r?\n/);
  const inFence = findFences(lines);
  const commands: string[] = [];
  const push = (raw: string) => {
    const text = raw.trim().replace(/^[-*+]\s+/, "").replace(/^`([^`]+)`$/, "$1").trim();
    if (!text || none.test(text) || placeholder.test(text) || /^(?:`{3,}|~{3,})/.test(text)) return;
    commands.push(text);
  };
  let fieldIndent = -1;
  lines.forEach((line, index) => {
    if (inFence.has(index)) return;
    const match = commandField.exec(line);
    if (match) {
      fieldIndent = /^\s*/.exec(line)![0].length;
      push(match[1]!);
      return;
    }
    if (fieldIndent < 0 || !line.trim()) return;
    // 字段后续更深缩进的行视为同一条命令的续行；回到同级即结束收集。
    if (/^\s*/.exec(line)![0].length > fieldIndent) push(line);
    else fieldIndent = -1;
  });
  return [...new Set(commands)];
}

/**
 * 把获批方案正文转成执行条目：非空正文恒返回承载整份方案的单个条目。
 * requireStructured 保留在签名中以兼容既有调用方，不再触发任何结构校验。
 */
export function parseApprovedPlanTasks(content: string, _requireStructured = false): TaskItem[] {
  const text = content.trim();
  if (!text) return [];
  const commands = readVerificationCommands(text);
  return [{
    id: "task_1",
    executionGuidance: text,
    ...(commands.length ? { verificationCommands: commands } : {}),
    status: "pending",
    dependsOn: [],
    retryCount: 0,
    maxRetries: 2,
  }];
}
