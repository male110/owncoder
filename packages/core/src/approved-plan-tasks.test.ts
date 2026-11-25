import { describe, expect, it } from "vitest";
import { parseApprovedPlanTasks, parseTasksFromMarkdown } from "./plans.ts";

function task(n: number, file: string, dependency = "无"): string {
  return [
    `${n}. 实现成果${n}`,
    `   - 成果: 成果${n}`,
    `   - 写入文件: ${file}`,
    `   - 依赖: ${dependency}`,
    `   - 实现: 调整 ${file} 的 exportData，保留原字段`,
    `   - 验收: 成果${n}须可读取，字段缺失即失败`,
  ].join("\n");
}

function plan(...steps: string[]): string {
  return ["# 目标", "保留导出兼容性", "## 1. 编号步骤", ...steps,
    "## 相关文件与证据", "以 exportData 为准", "## 风险与不确定性", "旧字段不能删除",
    "## 验证方式", "1. 跨模块验收"].join("\n");
}

const topology = (tasks: ReturnType<typeof parseApprovedPlanTasks>) => tasks.map(({ id, dependsOn }) => [id, dependsOn]);

describe("获批 Planner 的自由格式方案", () => {
  it("旧多步正文不再拆成任务链，整份方案作为单个条目承载", () => {
    const files = ["a", "a", "a", "a", "b", "b", "c", "c", "d", "a", "d", "e", "e"];
    const body = plan(...files.map((file, i) => [
      `${i + 1}. 调整 \`src/${file}.ts\` 的操作${i + 1}`,
      `   - 文件: src/${file}.ts, src/${file}.test.ts`,
      `   - 验收: 操作${i + 1}通过`,
    ].join("\n")));
    // 旧 Markdown 解析器保持原样（历史兼容路径），与获批方案解析互不影响。
    const legacy = parseTasksFromMarkdown(body);
    expect(topology(legacy)).toEqual(files.map((_, i) => [`task_${i + 1}`, i ? [`task_${i}`] : []]));
    for (const structured of [false, true]) {
      const tasks = parseApprovedPlanTasks(body, structured);
      expect(topology(tasks)).toEqual([["task_1", []]]);
      expect(tasks[0]?.executionGuidance).toBe(body.trim());
      expect(tasks[0]?.executionGuidance).toContain("操作10");
    }
  });

  it("自由格式方案（无章节、无编号）原样保存为单个条目", () => {
    const proposal = [
      "## 方案",
      "把 `packages/core/src/plans.ts` 的批准判定改为只看正文非空，",
      "再让 `session-plans.ts` 绑定整份方案。已确认调用点，未确认桌面端展示影响。",
    ].join("\n");
    expect(parseApprovedPlanTasks(proposal)).toMatchObject([
      { id: "task_1", executionGuidance: proposal, dependsOn: [], status: "pending" },
    ]);
  });

  it.each([
    [[task(1, "a.ts"), task(1, "b.ts")]],
    [[task(1, "a.ts", "task_3 => 成果3"), task(2, "b.ts")]],
    [[task(1, "a.ts", "task_2 => 成果2"), task(2, "b.ts", "task_1 => 成果1")]],
    [[task(1, "src/a.ts"), task(2, "./src\\a.ts")]],
    [[task(1, "../outside.ts")]],
    [[task(1, "a.ts"), task(2, "b.ts", "task_1")]],
    [[task(1, "a.ts").replace(/.*验收:.*\n?/, "")]],
    [[task(1, "a.ts").replace("成果: 成果1", "成果: 待补充")]],
    [[`${task(1, "a.ts")}\n   - 验证命令:`]],
    [[`${task(1, "a.ts")}\n   - 验证命令: 待补充`]],
    [[`${task(1, "a.ts")}\n   - 验证命令: 待补充\n   - 验证命令: pnpm test`]],
    [[`${task(1, "a.ts")}\n   - 写入文件: 随便写的一句话`]],
  ] as const)("结构不规范的方案 %# 不再被拒绝，也不拆成多任务", (steps) => {
    const body = plan(...steps);
    for (const structured of [false, true]) {
      const tasks = parseApprovedPlanTasks(body, structured);
      expect(topology(tasks)).toEqual([["task_1", []]]);
      expect(tasks[0]?.executionGuidance).toBe(body.trim());
    }
  });

  it("缺少写入文件等字段时同样不降级、不抛错", () => {
    const incomplete = task(1, "a.ts").replace("   - 写入文件: a.ts\n", "");
    const body = plan(incomplete);
    expect(parseApprovedPlanTasks(body)[0]?.executionGuidance).toBe(body.trim());
  });

  it("正文里的依赖与编号只是方案文字，不生成任务图", () => {
    const consumer = task(2, "b.ts", "task_1 => 成果1").replace("实现: ", "实现: 使用成果1作为导出输入；");
    const body = plan(consumer, task(1, "a.ts"));
    expect(topology(parseApprovedPlanTasks(body, true))).toEqual([["task_1", []]]);
    expect(parseApprovedPlanTasks(body, true)[0]?.executionGuidance).toContain("使用成果1作为导出输入");
  });

  it("未闭合代码块、含空格路径、重复文件声明都不阻断保存", () => {
    for (const body of [
      plan(task(1, "`src/my file.ts`"), task(2, "`./src\\my file.ts`")),
      `${plan(task(1, "a.ts"))}\n\`\`\`ts\nconst a = 1;`,
      "只有一句话的方案。",
    ]) {
      expect(() => parseApprovedPlanTasks(body, true)).not.toThrow();
      expect(parseApprovedPlanTasks(body, true)).toHaveLength(1);
    }
  });

  it("空正文返回空清单（空计划拒绝由调用方负责）", () => {
    for (const empty of ["", "   ", "\n\t\n"]) {
      expect(parseApprovedPlanTasks(empty)).toEqual([]);
      expect(parseApprovedPlanTasks(empty, true)).toEqual([]);
    }
  });

  it("长正文完整保留，并尽力提取显式验证命令", () => {
    const tail = "兼容条件及详细证据。".repeat(1600);
    const body = plan(`${task(1, "a.ts")}\n     ${tail}\n     末尾验收：按完整清单复核\n   - 验证命令: pnpm test`, task(2, "b.ts"))
      .replace("保留导出兼容性", `保留导出兼容性：${tail}目标尾标记\n## 约束\n只改规划基础设施。`)
      .replace("旧字段不能删除", `${tail}风险尾标记`)
      .replace("1. 跨模块验收", `${tail}验证尾标记`);
    const tasks = parseApprovedPlanTasks(body, true);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.executionGuidance).toBe(body.trim());
    expect(tasks[0]?.executionGuidance).toContain(`${tail}目标尾标记`);
    expect(tasks[0]?.executionGuidance).toContain("只改规划基础设施。");
    expect(tasks[0]?.executionGuidance).toContain(`${tail}风险尾标记`);
    expect(tasks[0]?.executionGuidance).toContain(`${tail}验证尾标记`);
    expect(tasks[0]?.verificationCommands).toEqual(["pnpm test"]);
  });

  it("没有显式验证命令时不写该字段，代码围栏内的示例不被误提取", () => {
    expect(parseApprovedPlanTasks("方案：调整导出。")[0]?.verificationCommands).toBeUndefined();
    const fenced = ["方案：调整导出。", "```bash", "验证命令: pnpm build", "```"].join("\n");
    expect(parseApprovedPlanTasks(fenced)[0]?.verificationCommands).toBeUndefined();
    const multi = ["方案：调整导出。", "- 验证命令: pnpm test", "  pnpm typecheck"].join("\n");
    expect(parseApprovedPlanTasks(multi)[0]?.verificationCommands).toEqual(["pnpm test", "pnpm typecheck"]);
  });
});
