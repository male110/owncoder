import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCompletionStream } from "@owncoder/llm";
import { createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import * as projectInformation from "./project-information.ts";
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

vi.mock("@owncoder/llm", async (original) => ({ ...await original<typeof import("@owncoder/llm")>(), chatCompletionStream: vi.fn() }));

const header = "# demo 架构与代码生成约定\n\n仅保留会影响代码生成正确性的架构约束、技术版本与定位信息。\n";
const overview = "## 概览与依赖方向\n\n- 演示仓库\n";
const childPath = childProjectInformationPath("apps")!;
const rootState = join(".owncoder", "project-information.state.json");
const fiveDays = 5 * 24 * 60 * 60 * 1000;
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
  vi.restoreAllMocks();
  vi.clearAllMocks();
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

it("总档探测失败不启动生成，恢复后仍遵守五天冷却", async () => {
  const failedAt = Date.UTC(2026, 0, 1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(failedAt);
  vi.spyOn(projectInformation, "probeWorkspaceProjectInformation").mockResolvedValueOnce({
    status: "unreadable", reason: "无法检查项目信息：EIO", probeFailed: true,
  });
  const { draft, options, events } = opts();
  const prepare = () => prepareTurnProjectInformation(options, {} as never, true);

  await expect(prepare()).resolves.toEqual({ status: "failed", pending: [] });
  expect(JSON.parse(await readFile(join(root, rootState), "utf8"))).toEqual({ lastFailedAt: failedAt });
  await expect(prepare()).resolves.toEqual({ status: "skipped", pending: [] });
  expect(draft).not.toHaveBeenCalled();
  expect(events).toEqual([]);

  clock.mockReturnValue(failedAt + fiveDays);
  await expect(prepare()).resolves.toEqual({ status: "drafted", pending: [] });
  expect(draft).toHaveBeenCalledOnce();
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
  vi.mocked(chatCompletionStream).mockImplementation(async (_model, messages) => ({ choices: [{ message: messages.some(({ role }) => role === "tool")
    ? { role: "assistant", content }
    : { role: "assistant", tool_calls: [{ id: "root", type: "function", function: { name: "list_dir", arguments: '{"path":"."}' } }] },
  }] } as Awaited<ReturnType<typeof chatCompletionStream>>));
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

it("模型失败不报错，同一路径在五天内不会重新进入生成阶段，期满可重试并清除记录", async () => {
  const failedAt = Date.UTC(2026, 0, 1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(failedAt);
  const statePath = join(root, rootState);
  await writeFile(join(root, "main.ts"), "export {};\n");
  vi.mocked(chatCompletionStream).mockRejectedValueOnce(new Error("模型暂不可用"));

  const first = opts();
  first.options.draftProjectInformation = createProjectInformationDraftCoordinator(first.options);
  await expect(prepareTurnProjectInformation(first.options, {} as never, true)).resolves.toEqual({ status: "failed", pending: [] });
  expect(first.options.projectInformationSnapshot?.status).toBe("missing");
  expect(first.events.map(({ type }) => type)).toEqual(["stage_start", "stage_done"]);
  expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual({ lastFailedAt: failedAt });

  clock.mockReturnValue(failedAt + fiveDays - 1);
  const next = opts();
  await expect(prepareTurnProjectInformation(next.options, {} as never, true)).resolves.toEqual({ status: "skipped", pending: [] });
  expect(next.draft).not.toHaveBeenCalled();
  expect(next.events).toEqual([]);
  const draftDirectly = createProjectInformationDraftCoordinator(next.options);
  await expect(draftDirectly({ model: {} as never, effectiveInput: "介绍这个项目" })).resolves.toMatchObject({ status: "skipped" });
  expect(chatCompletionStream).toHaveBeenCalledTimes(1);
  expect(JSON.parse(await readFile(statePath, "utf8"))).toEqual({ lastFailedAt: failedAt });

  clock.mockReturnValue(failedAt + fiveDays);
  vi.mocked(chatCompletionStream).mockImplementation(async (_model, messages) => ({ choices: [{ message: messages.some(({ role }) => role === "tool")
    ? { role: "assistant", content: '{"workspace":{"overview":["演示仓库"]}}' }
    : { role: "assistant", tool_calls: [{ id: "root", type: "function", function: { name: "list_dir", arguments: '{"path":"."}' } }] },
  }] } as Awaited<ReturnType<typeof chatCompletionStream>>));
  next.options.draftProjectInformation = createProjectInformationDraftCoordinator(next.options);
  await expect(prepareTurnProjectInformation(next.options, {} as never, true)).resolves.toEqual({ status: "drafted", pending: [] });
  expect(next.options.projectInformationSnapshot?.status).toBe("available");
  await expect(readFile(statePath)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([false, true])("起草回调失败后记录冷却并收尾（抛异常：%s）", async (throws) => {
  const { options, events } = opts();
  const draft = vi.fn(async () => {
    if (throws) throw new Error("无法写入项目信息");
    return { status: "failed" as const, created: [] };
  });
  options.draftProjectInformation = draft;
  await expect(prepareTurnProjectInformation(options, {} as never, true)).resolves.toEqual({ status: "failed", pending: [] });
  await expect(prepareTurnProjectInformation(options, {} as never, true)).resolves.toEqual({ status: "skipped", pending: [] });
  expect(draft).toHaveBeenCalledTimes(1);
  expect(events.map(({ type }) => type)).toEqual(["stage_start", "stage_done"]);
});

it("状态文件损坏时忽略记录并允许生成", async () => {
  await writeFile(join(root, rootState), '{"lastFailedAt":');
  const { draft, options } = opts();
  await expect(prepareTurnProjectInformation(options, {} as never, true)).resolves.toEqual({ status: "drafted", pending: [] });
  expect(draft).toHaveBeenCalledOnce();
});

it("状态文件无法写入时，生成失败也不传播异常", async () => {
  await mkdir(join(root, rootState));
  await writeFile(join(root, ".owncoder", "project-information-retries"), "不可用的状态目录");
  const { options, events } = opts();
  options.draftProjectInformation = vi.fn(async () => { throw new Error("生成失败"); });
  await expect(prepareTurnProjectInformation(options, {} as never, true)).resolves.toEqual({ status: "failed", pending: [] });
  expect(events.map(({ type }) => type)).toEqual(["stage_start", "stage_done"]);
});

it("用户取消不记录生成失败", async () => {
  const { options } = opts();
  const controller = new AbortController();
  options.signal = controller.signal;
  vi.mocked(chatCompletionStream).mockImplementationOnce(async () => {
    controller.abort();
    throw new Error("本轮取消");
  });
  options.draftProjectInformation = createProjectInformationDraftCoordinator(options);
  await expect(prepareTurnProjectInformation(options, {} as never, true)).resolves.toEqual({ status: "aborted", pending: [] });
  await expect(readFile(join(root, rootState))).rejects.toMatchObject({ code: "ENOENT" });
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

it("补建子档失败后只冷却该路径，其余子档仍可补建", async () => {
  const failedAt = Date.UTC(2026, 0, 1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(failedAt);
  await mkdir(join(root, "apps"));
  await mkdir(join(root, "libs"));
  const otherChildPath = childProjectInformationPath("libs")!;
  await writeFile(join(root, PROJECT_INFORMATION_FILE), `${indexedDoc}| libs | libs | 公共库 | ${otherChildPath} |\n`);
  const { options, events } = opts();
  options.askUser = vi.fn(async () => "");
  const publish = vi.spyOn(projectInformation, "createProjectInformationFile").mockRejectedValueOnce(new Error("无法发布子档"));
  const childState = join(root, ".owncoder", "projects", "apps", "project-information.state.json");
  const prepare = () => prepareTurnProjectInformation(options, {} as never, true);

  await expect(prepare()).resolves.toEqual({ status: "present", pending: [] });
  expect(JSON.parse(await readFile(childState, "utf8"))).toEqual({ lastFailedAt: failedAt });
  await expect(readFile(join(root, rootState))).rejects.toMatchObject({ code: "ENOENT" });

  await expect(prepare()).resolves.toEqual({ status: "present", pending: [] });
  expect(publish).toHaveBeenCalledTimes(2);
  expect(await readFile(join(root, otherChildPath), "utf8")).toContain("公共库");
  await expect(readFile(join(root, childPath))).rejects.toMatchObject({ code: "ENOENT" });
  expect(events).toEqual([]);

  clock.mockReturnValue(failedAt + fiveDays);
  await expect(prepare()).resolves.toEqual({ status: "present", pending: [] });
  expect(publish).toHaveBeenCalledTimes(3);
  expect(await readFile(join(root, childPath), "utf8")).toContain("前端");
  await expect(readFile(childState)).rejects.toMatchObject({ code: "ENOENT" });
});

it("补建路径被占用时记录子档失败，移除占用后也不会提前重试", async () => {
  const failedAt = Date.UTC(2026, 0, 1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(failedAt);
  await mkdir(join(root, "apps"));
  await writeFile(join(root, PROJECT_INFORMATION_FILE), indexedDoc);
  const projects = join(root, ".owncoder", "projects");
  await mkdir(projects);
  const occupied = join(projects, "apps");
  await writeFile(occupied, "占用子档目录");
  const { options, events } = opts();
  options.askUser = vi.fn(async () => "");
  const publish = vi.spyOn(projectInformation, "createProjectInformationFile");
  const prepare = () => prepareTurnProjectInformation(options, {} as never, true);

  await expect(prepare()).resolves.toEqual({ status: "present", pending: [] });
  expect(await projectInformation.isProjectInformationCoolingDown(root, childPath)).toBe(true);
  expect(await projectInformation.isProjectInformationCoolingDown(root, PROJECT_INFORMATION_FILE)).toBe(false);
  await rm(occupied);

  clock.mockReturnValue(failedAt + fiveDays - 1);
  await expect(prepare()).resolves.toEqual({ status: "present", pending: [] });
  expect(publish).not.toHaveBeenCalled();
  expect(events).toEqual([]);

  clock.mockReturnValue(failedAt + fiveDays);
  await expect(prepare()).resolves.toEqual({ status: "present", pending: [] });
  expect(publish).toHaveBeenCalledOnce();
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
