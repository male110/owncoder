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

describe("获批 Planner 的成果清单", () => {
  it("旧 13 步按共同写入文件归并，不再生成 13 项依赖链", () => {
    const files = ["a", "a", "a", "a", "b", "b", "c", "c", "d", "a", "d", "e", "e"];
    const body = plan(...files.map((file, i) => [
      `${i + 1}. 调整 \`src/${file}.ts\` 的操作${i + 1}`,
      `   - 文件: src/${file}.ts, src/${file}.test.ts`,
      `   - 验收: 操作${i + 1}通过`,
    ].join("\n")));
    const legacy = parseTasksFromMarkdown(body);
    expect(topology(legacy)).toEqual(files.map((_, i) => [`task_${i + 1}`, i ? [`task_${i}`] : []]));
    const grouped = parseApprovedPlanTasks(body);
    expect(topology(grouped)).toEqual([1, 5, 7, 9, 12].map((n) => [`task_${n}`, []]));
    expect(grouped[0]?.executionGuidance).toContain("操作10");
    expect(grouped[0]?.acceptance).toBe("操作1通过\n操作2通过\n操作3通过\n操作4通过\n操作10通过");
    expect(() => parseApprovedPlanTasks(body, true)).toThrow(/重新生成/);
  });

  it("按声明保留两个独立任务，仅依赖实际消费的上游成果", () => {
    expect(topology(parseApprovedPlanTasks(plan(task(1, "src/a.ts"), task(2, "src/b.ts"), task(3, "无", "task_1 => 成果1")), true)))
      .toEqual([["task_1", []], ["task_2", []], ["task_3", ["task_1"]]]);
  });

  it.each([
    [[task(1, "a.ts"), task(1, "b.ts")], /ID 重复/],
    [[task(1, "a.ts", "task_3 => 成果3"), task(2, "b.ts")], /不存在的依赖/],
    [[task(1, "a.ts", "task_2 => 成果2"), task(2, "b.ts", "task_1 => 成果1")], /循环依赖/],
    [[task(1, "src/a.ts"), task(2, "./src\\a.ts")], /同时由/],
    [[task(1, "../outside.ts")], /工作区相对文件路径/],
    [[task(1, "a.ts"), task(2, "b.ts", "task_1 => 按顺序执行")], /未准确引用/],
    [[task(1, "a.ts"), task(2, "b.ts", "task_1")], /上游产物/],
    [[task(1, "a.ts").replace(/.*验收:.*\n?/, "")], /缺少可验收/],
    [[task(1, "a.ts").replace("成果: 成果1", "成果: 待补充")], /缺少可验收/],
    [[`${task(1, "a.ts")}\n   - 验证命令:`], /验证命令不能为空/],
    [[`${task(1, "a.ts")}\n   - 验证命令: 待补充`], /验证命令须每行/],
    [[task(1, "a.ts"), task(2, "b.ts", "task_1 => 成果1"), task(3, "c.ts", "task_2 => 成果2")], /串成全链/],
  ] as const)("拒绝无效清单 %#", (steps, reason) => {
    expect(() => parseApprovedPlanTasks(plan(...steps), true)).toThrow(reason);
  });

  it("已有成果契约标记但缺字段时，批准路径不能降级为旧 Markdown", () => {
    const incomplete = task(1, "a.ts").replace("   - 写入文件: a.ts\n", "");
    expect(() => parseApprovedPlanTasks(plan(incomplete))).toThrow(/缺少可验收/);
  });

  it("保留真实串行依赖，不受正文编号顺序影响", () => {
    const consumer = task(2, "b.ts", "task_1 => 成果1").replace("实现: ", "实现: 使用成果1作为导出输入；");
    expect(topology(parseApprovedPlanTasks(plan(consumer, task(1, "a.ts")), true)))
      .toEqual([["task_2", ["task_1"]], ["task_1", []]]);
  });

  it("旧计划的归并不会把显式交接变成环", () => {
    const steps = ["1. 修改 a.ts", "2. 修改 b.ts\n   - 依赖: task_1", "3. 更新 a.ts\n   - 依赖: task_2"];
    expect(topology(parseApprovedPlanTasks(plan(...steps))))
      .toEqual([["task_1", []], ["task_2", ["task_1"]], ["task_3", ["task_2"]]]);
  });

  it("兼容未带步骤标题的旧编号正文，但不会误用验证章节的编号", () => {
    const body = "# 目标\n核对导出\n## 验证方式\n1. 比较字段";
    expect(parseApprovedPlanTasks(body)).toMatchObject([{ id: "task_1", executionGuidance: body, dependsOn: [] }]);
    const numbered = body.replace("## 验证方式", "1. 检查入口\n2. 核对内容\n## 验证方式");
    expect(topology(parseApprovedPlanTasks(numbered))).toEqual([["task_1", []], ["task_2", []]]);
  });

  it("允许反引号中的含空格路径，并检测同一文件的重复声明", () => {
    expect(() => parseApprovedPlanTasks(plan(task(1, "`src/my file.ts`")), true)).not.toThrow();
    expect(() => parseApprovedPlanTasks(plan(task(1, "`src/my file.ts`"), task(2, "`./src\\my file.ts`")), true)).toThrow(/同时由/);
  });

  it("保留长目标、边界、风险、全局验证以及步骤验收的最后一项", () => {
    const tail = "兼容条件及详细证据。".repeat(1600);
    const body = plan(`${task(1, "a.ts")}\n     ${tail}\n     末尾验收：按完整清单复核\n   - 验证命令: pnpm test`, task(2, "b.ts"))
      .replace("保留导出兼容性", `保留导出兼容性：${tail}目标尾标记\n## 约束\n只改规划基础设施。`)
      .replace("旧字段不能删除", `${tail}风险尾标记`)
      .replace("1. 跨模块验收", `${tail}验证尾标记`);
    const tasks = parseApprovedPlanTasks(body, true);
    expect(tasks).toHaveLength(2);
    for (const item of tasks) {
      expect(item.executionGuidance).toContain(`${tail}目标尾标记`);
      expect(item.executionGuidance).toContain("只改规划基础设施。");
      expect(item.executionGuidance).toContain(`${tail}风险尾标记`);
      expect(item.executionGuidance).toContain(`${tail}验证尾标记`);
    }
    expect(tasks[0]?.acceptance).toContain(`${tail}\n末尾验收：按完整清单复核`);
    expect(tasks[0]?.verificationCommands).toEqual(["pnpm test"]);
  });
});
