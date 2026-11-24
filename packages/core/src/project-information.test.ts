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

const header = "# 项目信息 v1\n更新日期: 2024-02-29\n";
const decisions = (body: string) => `${header}## 已确认决定\n- ${body}\n`;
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
  it("接受 UTF-8 BOM、CRLF 和闰日；保留事实和已确认决定，隔离拟议事项", () => {
    const source = header + "## 可核实事实\n- 通过集成测试验收\n## 已确认决定\n- ! 不访问生产服务\n"
      + "## 拟议／待确认\n- 尚未采用的验证命令\n## 定位索引\n- ui | 界面 | packages\\ui | 桌面界面 | 修改窗口时\n";
    const result = validateProjectInformation("\uFEFF" + source.replace(/\n/g, "\r\n"), "workspace");
    expect(result.status).toBe("available");
    if (result.status !== "available") throw new Error(result.reason);
    expect(result.updatedOn).toBe("2024-02-29");
    expect(result.text).toContain("不授予权限");
    expect(result.text).toContain("通过集成测试验收");
    expect(result.text).toContain("不访问生产服务");
    expect(result.text).not.toContain("尚未采用");
    expect(result.visibleIndex).toEqual([
      { id: "ui", name: "界面", directory: "packages/ui", responsibility: "桌面界面", whenToRead: "修改窗口时" },
    ]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.visibleIndex)).toBe(true);
    expect(Object.isFrozen(result.visibleIndex[0])).toBe(true);
  });

  it.each([
    ["版本", decisions("规则").replace("v1", "v2")],
    ["日期", decisions("规则").replace("2024-02-29", "2025-02-29")],
    ["残缺关键约束", decisions("! ")],
    ["非完整行", decisions("规则\n另一行")],
    ["空条目", decisions("")],
    ["不完整索引", header + "## 定位索引\n- a | A | packages/a | 职责\n"],
    ["重复标识", header + "## 定位索引\n- a | A | packages/a | 职责 | 场景\n- a | B | packages/b | 职责 | 场景\n"],
    ["重复目录", header + "## 定位索引\n- a | A | packages/a | 职责 | 场景\n- b | B | PACKAGES/A | 职责 | 场景\n"],
  ])("拒绝无效%s", (_, source) => {
    expect(validateProjectInformation(source, "workspace")).toMatchObject({ status: "invalid-format" });
  });

  it("按实际 UTF-8 渲染字节优先保留完整约束和索引，不暴露被省略索引", () => {
    const critical = "关键约束" + "约".repeat(1000);
    const ignored = "不能被截断的约束" + "长".repeat(500);
    const hugeIndex = "索引职责" + "责".repeat(500);
    const source = header + "## 可核实事实\n- " + "事".repeat(500)
      + `\n## 已确认决定\n- ! ${critical}\n- ! ${ignored}\n`
      + `## 定位索引\n- dropped | 长索引 | packages/long | ${hugeIndex} | 长场景\n`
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
    const sample = validateProjectInformation(decisions("x"), scope);
    if (sample.status !== "available") throw new Error(sample.reason);
    const body = "x".repeat(limit - Buffer.byteLength(sample.text) + 1);
    const exact = validateProjectInformation(decisions(body), scope);
    if (exact.status !== "available") throw new Error(exact.reason);
    expect(Buffer.byteLength(exact.text)).toBe(limit);
    expect(exact.omitted).toBe(false);
    const oversized = validateProjectInformation(decisions(body + "x"), scope);
    if (oversized.status !== "available") throw new Error(oversized.reason);
    expect(oversized.omitted).toBe(true);
    expect(oversized.text).not.toContain("xxx");
  });

  it("接受文件行数与 8 KiB 的精确上限，但拒绝超出的整份资料", () => {
    const fullLines = `${header}## 已确认决定\n` + "- 其他决定\n".repeat(PROJECT_INFORMATION_LIMITS.lines - 3);
    expect(validateProjectInformation(fullLines, "workspace").status).toBe("available");
    expect(validateProjectInformation(fullLines + "- 超限\n", "workspace")).toMatchObject({
      status: "invalid-format", reason: expect.stringContaining(`${PROJECT_INFORMATION_LIMITS.lines} 行`),
    });
    const exactBytes = decisions("x".repeat(8192 - Buffer.byteLength(decisions(""))));
    expect(validateProjectInformation(exactBytes, "workspace").status).toBe("available");
    expect(validateProjectInformation(exactBytes + "x", "workspace")).toMatchObject({ status: "invalid-format", reason: expect.stringContaining("8 KiB") });
  });

  it("子项目作用域使用更宽松预算，并拒绝写入工作区总览条目", () => {
    expect(CHILD_PROJECT_INFORMATION_LIMITS).toMatchObject({ lines: 400, fileBytes: 48 * 1024, renderedBytes: 16384 });
    expect(PROJECT_INFORMATION_LIMITS).toMatchObject({ lines: 64, fileBytes: 8192, renderedBytes: 4096 });
    const body = (text: string) => `${header}## 可核实事实\n- ${text}\n`;
    const many = body("事实正文") + "- 补充事实\n".repeat(200);
    expect(validateProjectInformation(many, "child").status).toBe("available");
    expect(validateProjectInformation(many, "workspace")).toMatchObject({ status: "invalid-format", reason: expect.stringContaining("64 行") });
    expect(validateProjectInformation(many + "- 超出\n".repeat(200), "child")).toMatchObject({
      status: "invalid-format", reason: expect.stringContaining("400 行"),
    });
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
    await put(root, Buffer.alloc(8193));
    expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "invalid-format", reason: expect.stringContaining("8 KiB") });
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
    await put(root, header + "## 定位索引\n- api | 接口 | packages/api | 接口服务 | 修改接口时\n");
    const child = join(root, "packages", "api");
    await put(child, decisions("子项目专属约束"));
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
    await put(child, header + "## 定位索引\n- nested | 嵌套 | nested | 职责 | 场景\n");
    expect(await readChildProjectInformation(root, "packages/api")).toMatchObject({ status: "invalid-format" });
    expect(await readWorkspaceProjectInformation(root)).toEqual(main);
  });
});
