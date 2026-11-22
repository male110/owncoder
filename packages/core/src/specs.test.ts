import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTasksFromMarkdown } from "./plans.ts";
import { featureDirRel, saveDesign, saveSpec, saveTasks, validateTasksContent } from "./specs.ts";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), "owncoder-specs-")); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

const SID = "s1";
const validSpec = "# 需求：登录流程\n\n- R1: 登录成功进入首页\n- R2: 登录失败时提示错误";
const validDesign = "# 设计：登录流程\n\n## 架构\n会话层处理 R1，认证服务处理 R2。";
const validTasks = [
  "# 任务：登录流程",
  "",
  "- [ ] 实现登录流程",
  "  - 依赖: 无",
  "  - 文件: src/login.ts",
  "  - 实现: 登录主流程",
  "  - 验收: 登录成功进入首页",
  "  - 需求: R1",
  "- [ ] 实现错误提示",
  "  - 依赖: task_1",
  "  - 文件: src/login.ts",
  "  - 实现: 错误提示分支",
  "  - 验收: 无效凭证提示错误",
  "  - 需求: R2",
].join("\n");

describe("三阶段落盘", () => {
  it("中文 feature 使用 docs 根目录扁平文件名", async () => {
    await saveSpec(root, "养生馆", "# 需求\n\n用户可以预约课程。", SID);
    await saveDesign(root, "养生馆", "# 设计\n\n预约服务接收课程请求。", SID);
    expect(await fs.readFile(join(root, "docs/养生馆-requirement.md"), "utf8")).toContain("预约课程");
    expect(await fs.readFile(join(root, "docs/养生馆-design.md"), "utf8")).toContain("预约服务");
  });

  it.each([
    validSpec,
    `${validSpec}\n- R1: 重复编号\n\n## 架构\n分层。`,
    "# 需求\n\n```ts\ninterface LoginRequest { user: string }\n```\n\n- src/login.ts: 登录实现",
  ])("保存需求正文，不限制编号或技术内容：%s", async (content) => {
    const path = await saveSpec(root, "login", content, SID);
    expect(path).toBe("docs/login-requirement.md");
    expect(await fs.readFile(join(root, path), "utf8")).toBe(`${content}\n`);
  });

  it.each([validDesign, "# 设计\n\n只有草稿。", "# 设计\n\n## 架构\n仅引用 R9。"])(
    "保存设计正文，不限制技术细节或需求追踪：%s", async (content) => {
      await saveSpec(root, "login", validSpec, SID);
      const path = await saveDesign(root, "login", content, SID);
      expect(path).toBe("docs/login-design.md");
      expect(await fs.readFile(join(root, path), "utf8")).toBe(`${content}\n`);
    },
  );

  it.each([validTasks, "# 任务\n\n1. 先做登录", "# 任务\n\n- [ ] 登录\n  - 需求: R9"])(
    "保存任务正文，不限制复选框、字段或需求引用：%s", async (content) => {
      await saveDesign(root, "login", validDesign, SID);
      const path = await saveTasks(root, "login", content, SID);
      expect(path).toBe(`${featureDirRel("login", SID)}/tasks.md`);
      expect(await fs.readFile(join(root, path), "utf8")).toBe(`${content}\n`);
    },
  );

  it.each([saveSpec, saveDesign, saveTasks])("%s 支持空正文并保留标题和末尾换行", async (save) => {
    const path = await save(root, "login", "", SID);
    expect(await fs.readFile(join(root, path), "utf8")).toMatch(/^# .+\n\n$/);
  });
});

describe("启动执行时的任务清单校验", () => {
  it("接受 Kiro 风格任务列表", () => {
    expect(() => validateTasksContent(validTasks, validDesign)).not.toThrow();
  });

  it.each([
    ["", /empty/i],
    ["# 任务\n\n1. 先做登录", /checkbox/i],
    [validTasks.replace("  - 验收: 登录成功进入首页\n", ""), /missing required fields.*verification/i],
    [validTasks.replace("需求: R1", "需求: R7"), /unknown/i],
    [validTasks.split("- [ ] 实现错误提示")[0]!, /does not cover/i],
  ])("仍拒绝不符合执行要求的任务清单（%s）", (content, error) => {
    expect(() => validateTasksContent(content, validDesign)).toThrow(error);
  });
});

describe("与计划执行接口兼容", () => {
  it("Kiro 风格 tasks.md 可被 parseTasksFromMarkdown 解析为可执行任务", () => {
    const tasks = parseTasksFromMarkdown(validTasks);
    expect(tasks.length).toBe(2);
    expect(tasks[0]!.id).toBe("task_1");
    expect(tasks[0]!.status).toBe("pending");
    expect(tasks[0]!.executionGuidance).toContain("实现登录流程");
    expect(tasks[0]!.executionGuidance).toContain("文件/模块: src/login.ts");
    expect(tasks[0]!.executionGuidance).toContain("需求: R1");
    expect(tasks[0]!.acceptance).toContain("登录成功进入首页");
    expect(tasks[1]!.dependsOn).toEqual(["task_1"]);
  });

  it("保留多行字段、显式依赖和 checkbox 状态", () => {
    const body = [
      "# 任务",
      "- [x] 准备数据",
      "  - 文件: data/seed.ts",
      "  - 实现: 创建测试数据",
      "    并保证重复运行幂等",
      "  - 验收: 脚本可重复执行",
      "  - 需求: R1",
      "- [ ] 执行迁移",
      "  - 依赖: task_1",
      "  - 文件: db/migrate.ts",
      "  - 实现: 应用迁移",
      "  - 验收: 数据库结构正确",
      "  - 需求: R2",
    ].join("\n");
    const tasks = parseTasksFromMarkdown(body);
    expect(tasks[0]!.status).toBe("completed");
    expect(tasks[0]!.executionGuidance).toContain("并保证重复运行幂等");
    expect(tasks[1]!.dependsOn).toEqual(["task_1"]);
    expect(tasks[1]!.acceptance).toBe("数据库结构正确");
  });
});
