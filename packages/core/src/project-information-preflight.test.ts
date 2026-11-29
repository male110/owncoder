import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCompletion } from "@owncoder/llm";
import { createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import {
  childProjectInformationPath,
  PROJECT_INFORMATION_FILE,
  PROJECT_INFORMATION_INDEX_HINT,
  PROJECT_INFORMATION_PENDING_SECTION,
  readChildProjectInformation,
  readWorkspaceProjectInformation,
} from "./project-information.ts";
import { prepareTurnProjectInformation } from "./harness/loop/project-information-preflight.ts";
import type { AgentLoopOpts } from "./harness/loop/types.ts";

vi.mock("@owncoder/llm", async (original) => ({ ...await original<typeof import("@owncoder/llm")>(), chatCompletion: vi.fn() }));

const header = "# demo 架构与代码生成约定\n\n仅保留会影响代码生成正确性的架构约束、技术版本与定位信息。\n";
const overview = "## 概览与依赖方向\n\n- 演示仓库\n";
const childPath = childProjectInformationPath("apps")!;
const indexedDoc = `${header}\n${overview}\n## 子项目索引\n\n${PROJECT_INFORMATION_INDEX_HINT}\n\n`
  + `| 标识 | 目录 | 职责 | 子项目文档路径 |\n| --- | --- | --- | --- |\n| apps | apps | 前端 | ${childPath} |\n`;
const legacyPartial = `# 项目架构文档 v2\n更新日期: 2024-01-01\n## 1. 项目概述\n- 演示仓库\n`
  + `## ${PROJECT_INFORMATION_PENDING_SECTION}\n- 历史待补条目\n`;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "owncoder-pi-preflight-"));
  await mkdir(join(root, ".owncoder"), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function opts() {
  const events: { type: string; message?: string }[] = [];
  const draft = vi.fn(async () => ({ status: "saved", created: [PROJECT_INFORMATION_FILE] }));
  return { draft, events, options: {
    workspaceRoot: root, sessionId: "s", turnId: "t", userMessage: "介绍这个项目",
    draftProjectInformation: draft, onEvent: (event: { type: string }) => events.push(event),
    loadProjectInformationSnapshot: () => readWorkspaceProjectInformation(root),
  } as unknown as AgentLoopOpts };
}

it("总档缺失时起草并返回 drafted", async () => {
  const { draft, options } = opts();
  expect(await prepareTurnProjectInformation(options, {} as never, true)).toEqual({ status: "drafted", pending: [] });
  expect(draft).toHaveBeenCalledTimes(1);
});

it.each([
  { label: "新总档省略可选章", source: `${header}\n${overview}` },
  { label: "旧总档有哨兵", source: legacyPartial },
  { label: "旧总档无哨兵", source: "# 项目架构文档 v2\n更新日期: 2024-01-01\n- 项目名称：demo\n" },
  { label: "未知格式", source: "# 自定义标题\n" },
])("$label 时可读，不触发补写或重建", async ({ source }) => {
  const target = join(root, PROJECT_INFORMATION_FILE);
  await writeFile(target, source);
  const { draft, options, events } = opts();
  options.askUser = vi.fn(async () => "");
  expect(await prepareTurnProjectInformation(options, {} as never, true)).toEqual({ status: "present", pending: [] });
  expect(options.projectInformationSnapshot?.status).toBe("available");
  expect(draft).not.toHaveBeenCalled();
  expect(events.some(({ type }) => type === "warning")).toBe(false);
  expect(await readFile(target, "utf8")).toBe(source);
});

it("带六列索引和目录树的旧 v2 总档只读，不起草或修复缺失子档", async () => {
  await mkdir(join(root, "apps"));
  const target = join(root, PROJECT_INFORMATION_FILE);
  const source = "# 项目架构文档 v2\n更新日期: 2024-01-01\n## 1. 项目概述\n- 演示仓库\n"
    + "## 3. 完整目录 & 包说明\n- apps/\n"
    + `## 子项目索引\n- apps | 应用 | apps | 前端 | 修改界面时 | ${childPath}\n`;
  await writeFile(target, source);
  const { draft, options, events } = opts();
  options.askUser = vi.fn(async () => "");

  expect(await prepareTurnProjectInformation(options, {} as never, true)).toEqual({ status: "present", pending: [] });
  expect(options.projectInformationSnapshot?.status).toBe("available");
  expect(draft).not.toHaveBeenCalled();
  expect(await readFile(target, "utf8")).toBe(source);
  await expect(readFile(join(root, childPath), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  expect(events.map(({ message }) => message)).not.toContain("项目信息未能完整生成（模型未返回可校验的草稿格式），本轮继续。");
});

it.each([
  { label: "JSON 语法残缺", content: '{"workspace":' },
  { label: "JSON 顶层为数组", content: "```json\n[]\n```" },
])("$label 时仍能生成总档，不发格式或生成失败告警", async ({ content }) => {
  await writeFile(join(root, "main.ts"), "export {};\n");
  vi.mocked(chatCompletion).mockImplementation(async (_model, messages) => ({ choices: [{ message: messages.some(({ role }) => role === "tool")
    ? { role: "assistant", content }
    : { role: "assistant", tool_calls: [{ id: "root", type: "function", function: { name: "list_dir", arguments: '{"path":"."}' } }] },
  }] } as Awaited<ReturnType<typeof chatCompletion>>));
  const { options, events } = opts();
  options.draftProjectInformation = createProjectInformationDraftCoordinator(options);
  expect(await prepareTurnProjectInformation(options, {} as never, true)).toEqual({ status: "drafted", pending: [] });
  const generated = await readFile(join(root, PROJECT_INFORMATION_FILE), "utf8");
  expect(generated).toContain("## 完整目录 & 包说明");
  expect(generated).toMatch(/└── main\.ts/u);
  expect(generated).not.toContain("仓库定位：");
  const warnings = events.filter(({ type }) => type === "warning").map(({ message }) => message).join("\n");
  expect(warnings).not.toContain("模型未返回可校验的草稿格式");
  expect(warnings).not.toContain("项目信息未能完整生成");
});

it("总档仍缺失且写入失败时，后续轮次可重试并提示真实原因", async () => {
  const { options, events } = opts();
  const reason = "无法写入项目信息：EACCES";
  const draft = vi.fn(async () => ({ status: "failed" as const, created: [], reason }));
  options.draftProjectInformation = draft;
  for (let turn = 0; turn < 4; turn++) {
    expect(await prepareTurnProjectInformation(options, {} as never, true)).toEqual({ status: "failed", pending: [] });
  }
  expect(draft).toHaveBeenCalledTimes(4);
  const warnings = events.filter(({ type }) => type === "warning");
  expect(warnings).toHaveLength(4);
  expect(warnings.every(({ message }) => message?.includes(reason))).toBe(true);
});

it("非模板总档的四列索引仍可用于补建子档，不重新起草总档", async () => {
  await mkdir(join(root, "apps"));
  const target = join(root, PROJECT_INFORMATION_FILE);
  const source = indexedDoc.replace(header, "自定义总档标题\n自定义介绍。\n");
  await writeFile(target, source);
  const { draft, options } = opts();
  options.askUser = vi.fn(async () => "");
  expect(await prepareTurnProjectInformation(options, {} as never, true)).toEqual({ status: "present", pending: [] });
  expect(draft).not.toHaveBeenCalled();
  expect(await readFile(target, "utf8")).toBe(source);
  const child = await readFile(join(root, childPath), "utf8");
  expect(child).toMatch(/^# apps 架构与代码生成约定\n/u);
  expect(child).toContain("- 前端");
  expect(await readChildProjectInformation(root, "apps")).toMatchObject({ status: "available" });
});

it("索引最后一个目录不存在时移除整个索引章，不留下空表格", async () => {
  const target = join(root, PROJECT_INFORMATION_FILE);
  await writeFile(target, indexedDoc);
  const { draft, options } = opts();
  options.askUser = vi.fn(async () => "");
  expect(await prepareTurnProjectInformation(options, {} as never, true)).toEqual({ status: "present", pending: [] });
  expect(draft).not.toHaveBeenCalled();
  const repaired = await readFile(target, "utf8");
  expect(repaired).toContain(overview.trim());
  expect(repaired).not.toContain("## 子项目索引");
  expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "available", visibleIndex: [] });
});
