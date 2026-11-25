import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHILD_PROJECT_INFORMATION_LIMITS,
  createProjectInformationSnapshotLoader,
  PROJECT_INFORMATION_FILE,
  PROJECT_INFORMATION_LIMITS,
  readChildProjectInformation,
  readWorkspaceProjectInformation,
  validateProjectInformation,
} from "./project-information.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const header = "# 项目架构文档 v2\n更新日期: 2024-02-29\n";
const decisions = (body: string) => `${header}## 1. 项目概述\n- ${body}\n`;
const childDecisions = (body: string) => `${header}## 项目概述\n- ${body}\n`;
let parent: string;
let root: string;
let neighbor: string;

beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "owncoder-project-info-"));
  root = join(parent, "work");
  neighbor = join(parent, "work-neighbor");
  await mkdir(root);
  await mkdir(neighbor);
});
afterEach(async () => {
  await rm(parent, { recursive: true, force: true });
});

async function put(directory: string, content: string | Buffer) {
  const target = join(directory, PROJECT_INFORMATION_FILE);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
  return target;
}

describe("项目信息格式和预算", () => {
  it("接受 UTF-8 BOM、CRLF 和闰日；渲染速览与全部章节条目，按竖线解析索引", () => {
    const source = header + "- 项目名称：演示\n## 1. 项目概述\n- 通过集成测试验收\n## 2. 技术栈\n- pnpm workspace\n"
      + "## 3. 完整目录 & 包说明\n- src\n## 子项目索引\n- ui | 界面 | packages\\ui | 桌面界面 | 修改窗口时\n"
      + "## 5. 配置 & 环境约定\n- 尚未采用的验证命令\n";
    const result = validateProjectInformation("\uFEFF" + source.replace(/\n/g, "\r\n"), "workspace");
    expect(result.status).toBe("available");
    if (result.status !== "available") throw new Error(result.reason);
    expect(result.updatedOn).toBe("2024-02-29");
    expect(result.text).toContain("不授予权限");
    expect(result.text).toContain("- 项目名称：演示");
    expect(result.text).toContain("通过集成测试验收");
    expect(result.text).toContain("尚未采用");
    expect(result.visibleIndex).toEqual([
      { id: "ui", name: "界面", directory: "packages/ui", responsibility: "桌面界面", whenToRead: "修改窗口时",
        path: "packages/ui/.owncoder/project-information.md" },
    ]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.visibleIndex)).toBe(true);
    expect(Object.isFrozen(result.visibleIndex[0])).toBe(true);
  });

  it.each([
    ["版本", decisions("规则").replace("v2", "v3")],
    ["日期", decisions("规则").replace("2024-02-29", "2025-02-29")],
    ["未知章节", header + "## 未知章节\n- 条目\n"],
    ["乱序章节", header + "## 2. 技术栈\n- 条目\n## 1. 项目概述\n- 条目\n"],
    ["非完整行", decisions("规则\n另一行")],
    ["空条目", decisions("")],
    ["不完整索引", header + "## 子项目索引\n- a | A | packages/a | 职责\n"],
    ["重复标识", header + "## 子项目索引\n- a | A | packages/a | 职责 | 场景\n- a | B | packages/b | 职责 | 场景\n"],
    ["重复目录", header + "## 子项目索引\n- a | A | packages/a | 职责 | 场景\n- b | B | PACKAGES/A | 职责 | 场景\n"],
    ["六段路径与目录不一致", header + "## 子项目索引\n- a | A | packages/a | 职责 | 场景 | packages/b/.owncoder/project-information.md\n"],
    ["六段路径后缀非子档名", header + "## 子项目索引\n- a | A | packages/a | 职责 | 场景 | packages/a/README.md\n"],
    ["七段索引", header + "## 子项目索引\n- a | A | packages/a | 职责 | 场景 | packages/a/.owncoder/project-information.md | 多余\n"],
    ["未知速览标签", header + "- 未知标签：值\n## 1. 项目概述\n- 条目\n"],
    ["重复速览标签", header + "- 项目名称：甲\n- 项目名称：乙\n## 1. 项目概述\n- 条目\n"],
    ["速览条目在子项目档", childDecisions("规则").replace("## 项目概述", "- 项目名称：甲\n## 项目概述")],
  ])("拒绝无效%s", (_, source) => {
    expect(validateProjectInformation(source, "workspace")).toMatchObject({ status: "invalid-format" });
  });

  it("五段索引兼容并按目录派生子档路径；六段索引末列为与目录一致的子档路径", () => {
    const legacy = validateProjectInformation(header + "## 子项目索引\n- a | A | packages/a | 职责 | 场景\n", "workspace");
    expect(legacy.status).toBe("available");
    if (legacy.status !== "available") throw new Error(legacy.reason);
    expect(legacy.visibleIndex).toEqual([
      { id: "a", name: "A", directory: "packages/a", responsibility: "职责", whenToRead: "场景",
        path: "packages/a/.owncoder/project-information.md" },
    ]);
    const indexed = validateProjectInformation(header + "## 子项目索引\n- a | A | packages\\a | 职责 | 场景 | packages/a/.owncoder/project-information.md\n", "workspace");
    expect(indexed.status).toBe("available");
    if (indexed.status !== "available") throw new Error(indexed.reason);
    expect(indexed.visibleIndex).toEqual([
      { id: "a", name: "A", directory: "packages/a", responsibility: "职责", whenToRead: "场景",
        path: "packages/a/.owncoder/project-information.md" },
    ]);
    expect(indexed.text).toContain("packages/a | 职责 | 场景");
  });

  it("子项目档拒绝工作区速览与章节，工作区档拒绝子项目专属章节", () => {
    expect(validateProjectInformation(decisions("规则"), "child")).toMatchObject({ status: "invalid-format" });
    expect(validateProjectInformation(childDecisions("规则"), "child").status).toBe("available");
    expect(validateProjectInformation(decisions("规则"), "workspace").status).toBe("available");
    expect(validateProjectInformation(childDecisions("规则"), "workspace")).toMatchObject({ status: "invalid-format" });
    expect(validateProjectInformation(header + "## 子项目索引\n- a | A | packages/a | 职责 | 场景\n", "child"))
      .toMatchObject({ status: "invalid-format" });
  });

  it("按实际 UTF-8 渲染字节优先保留速览、完整约束和索引，不暴露被省略索引", () => {
    const critical = "关键约束" + "约".repeat(2000);
    const ignored = "不能被截断的约束" + "长".repeat(800);
    const hugeIndex = "索引职责" + "责".repeat(1000);
    const source = header + "- 项目名称：短速览\n## 1. 项目概述\n- " + critical + "\n- " + ignored + "\n"
      + `## 子项目索引\n- dropped | 长索引 | packages/long | ${hugeIndex} | 长场景\n`
      + "- kept | 短索引 | packages/short | 简短职责 | 修改时\n";
    const result = validateProjectInformation(source, "workspace");
    if (result.status !== "available") throw new Error(result.reason);
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(PROJECT_INFORMATION_LIMITS.renderedBytes);
    expect(result.omitted).toBe(true);
    expect(result.text).toContain(`\n- ${critical}\n`);
    expect(result.text).toContain("- kept | 短索引 | packages/short | 简短职责 | 修改时\n");
    expect(result.text).not.toMatch(/不能被截断的约束|dropped|索引职责|事事事/u);
    expect(result.visibleIndex.map((entry) => entry.id)).toEqual(["kept"]);
  });

  it.each(["workspace", "child"] as const)("%s 渲染恰好达到渲染预算时不省略，多一个字节则省略整条", (scope) => {
    const limit = (scope === "child" ? CHILD_PROJECT_INFORMATION_LIMITS : PROJECT_INFORMATION_LIMITS).renderedBytes;
    const sample = validateProjectInformation(scope === "child" ? childDecisions("x") : decisions("x"), scope);
    if (sample.status !== "available") throw new Error(sample.reason);
    const body = "x".repeat(limit - Buffer.byteLength(sample.text) + 1);
    const exact = validateProjectInformation(scope === "child" ? childDecisions(body) : decisions(body), scope);
    if (exact.status !== "available") throw new Error(exact.reason);
    expect(Buffer.byteLength(exact.text)).toBe(limit);
    expect(exact.omitted).toBe(false);
    const oversized = validateProjectInformation(scope === "child" ? childDecisions(body + "x") : decisions(body + "x"), scope);
    if (oversized.status !== "available") throw new Error(oversized.reason);
    expect(oversized.omitted).toBe(true);
    expect(oversized.text).not.toContain("xxx");
  });

  it("接受文件行数与 16 KiB 的精确上限，但拒绝超出的整份资料", () => {
    const fullLines = `${header}## 1. 项目概述\n` + "- 其他决定\n".repeat(PROJECT_INFORMATION_LIMITS.lines - 3);
    expect(validateProjectInformation(fullLines, "workspace").status).toBe("available");
    expect(validateProjectInformation(fullLines + "- 超限\n", "workspace")).toMatchObject({
      status: "invalid-format", reason: expect.stringContaining(`${PROJECT_INFORMATION_LIMITS.lines} 行`),
    });
    const exactBytes = decisions("x".repeat(16384 - Buffer.byteLength(decisions(""))));
    expect(validateProjectInformation(exactBytes, "workspace").status).toBe("available");
    expect(validateProjectInformation(exactBytes + "x", "workspace")).toMatchObject({ status: "invalid-format", reason: expect.stringContaining("16 KiB") });
  });

  it("子项目作用域使用更宽松预算，并拒绝写入工作区章节条目", () => {
    expect(CHILD_PROJECT_INFORMATION_LIMITS).toMatchObject({ lines: 400, fileBytes: 48 * 1024, renderedBytes: 16384 });
    expect(PROJECT_INFORMATION_LIMITS).toMatchObject({ lines: 128, fileBytes: 16384, renderedBytes: 8192 });
    const body = (text: string) => `${header}## 1. 项目概述\n- ${text}\n`;
    const many = body("事实正文") + "- 补充事实\n".repeat(124);
    expect(validateProjectInformation(many, "workspace").status).toBe("available");
    expect(validateProjectInformation(many + "- 超限\n", "workspace"))
      .toMatchObject({ status: "invalid-format", reason: expect.stringContaining("128 行") });
    expect(validateProjectInformation(childDecisions("规则") + "- 补充事实\n".repeat(200), "child").status).toBe("available");
    expect(validateProjectInformation(childDecisions("规则") + "- 补充事实\n".repeat(400), "child"))
      .toMatchObject({ status: "invalid-format", reason: expect.stringContaining("400 行") });
  });
});

describe("项目信息存储与回合快照", () => {
  it("惰性加载，当前回合保留首次读取，下一回合可读到更新，其他工作区独立", async () => {
    const current = createProjectInformationSnapshotLoader(root);
    await put(root, decisions("甲工作区"));
    await put(neighbor, decisions("乙工作区"));
    const first = current();
    expect(current()).toBe(first);
    const snapshot = await first;
    expect(snapshot).toMatchObject({ status: "available", text: expect.stringContaining("甲工作区") });
    await put(root, decisions("甲工作区已更新"));
    expect(await current()).toBe(snapshot);
    expect(await createProjectInformationSnapshotLoader(root)()).toMatchObject({ text: expect.stringContaining("甲工作区已更新") });
    expect(await createProjectInformationSnapshotLoader(neighbor)()).toMatchObject({ text: expect.stringContaining("乙工作区") });
  });

  it("区分缺失、不可读、非法 UTF-8 和文件超限，不写回或读取其他工作区", async () => {
    await put(neighbor, decisions("其他工作区"));
    const current = createProjectInformationSnapshotLoader(root);
    const missing = await current();
    expect(missing.status).toBe("missing");
    const target = await put(root, Buffer.from([0xff, 0xfe]));
    expect(await current()).toBe(missing);
    expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "invalid-format", reason: expect.stringContaining("UTF-8") });
    expect(await readFile(target)).toEqual(Buffer.from([0xff, 0xfe]));
    await put(root, Buffer.alloc(16385));
    expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "invalid-format", reason: expect.stringContaining("16 KiB") });
    expect(await readWorkspaceProjectInformation(join(parent, "unknown"))).toMatchObject({ status: "unreadable" });
    await rm(target);
    await mkdir(target);
    expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "not-regular-file" });
  });

  it("打开普通文件遇到 EACCES 时返回不可读而非缺失，且不覆盖原文件", async () => {
    const content = decisions("不能读");
    const target = await put(root, content);
    vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error("拒绝访问"), { code: "EACCES" }));
    expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "unreadable", reason: expect.stringContaining("EACCES") });
    expect(await readFile(target, "utf8")).toBe(content);
  });

  it("读取子文件时独立降级，不自动展开子项目，拒绝越界路径和目录联接", async () => {
    await put(root, header + "## 子项目索引\n- api | 接口 | packages/api | 接口服务 | 修改接口时\n");
    const child = join(root, "packages", "api");
    await put(child, childDecisions("子项目专属约束"));
    const main = await readWorkspaceProjectInformation(root);
    if (main.status !== "available") throw new Error(main.reason);
    expect(main.text).not.toContain("子项目专属约束");
    expect(await readChildProjectInformation(root, main.visibleIndex[0]!.directory)).toMatchObject({ text: expect.stringContaining("子项目专属约束") });
    expect(await readChildProjectInformation(root, "packages/missing")).toMatchObject({ status: "missing" });
    for (const path of ["../work-neighbor", "C:relative", "C:\\other", "\\\\server\\share", "/abs", "packages/.. /api", "packages/NUL.txt"]) {
      expect(await readChildProjectInformation(root, path)).toMatchObject({ status: "outside-workspace" });
    }
    await put(neighbor, decisions("不应外泄"));
    await symlink(neighbor, join(root, "linked"), "junction");
    expect(await readChildProjectInformation(root, "linked")).toMatchObject({ status: "outside-workspace" });
    await put(child, header + "## 子项目索引\n- nested | 嵌套 | nested | 职责 | 场景\n");
    expect(await readChildProjectInformation(root, "packages/api")).toMatchObject({ status: "invalid-format" });
    expect(await readWorkspaceProjectInformation(root)).toEqual(main);
  });
});
