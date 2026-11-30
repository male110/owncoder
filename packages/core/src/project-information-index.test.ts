import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCompletionStream } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import { maintainProjectInformation, ProjectInformationChanges } from "./project-information-maintenance.ts";
import * as projectInformation from "./project-information.ts";
import {
  childProjectInformationPath,
  createProjectInformationFile,
  discoverProjectInformationDraftSources,
  PROJECT_INFORMATION_FILE,
  PROJECT_INFORMATION_INDEX_HINT,
  readChildProjectInformation,
  readWorkspaceProjectInformation,
  readProjectInformationVersion,
  updateProjectInformationFile,
} from "./project-information.ts";

vi.mock("@owncoder/llm", async (original) => ({ ...await original<typeof import("@owncoder/llm")>(), chatCompletionStream: vi.fn() }));

const notice = "仅保留会影响代码生成正确性的架构约束、技术版本与定位信息。";
const indexHeader = "| 标识 | 目录 | 职责 | 子项目文档路径 |";
const indexSeparator = "|---|---|---|---|";
const title = (name: string) => `# ${name} 架构与代码生成约定\n\n${notice}\n`;
const index = (...rows: string[]) => ["## 子项目索引", "", PROJECT_INFORMATION_INDEX_HINT, "", indexHeader, indexSeparator, ...rows].join("\n");
const indexRow = (id: string, directory: string, responsibility: string) =>
  `| ${id} | ${directory} | ${responsibility} | ${childProjectInformationPath(directory)} |`;

let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), "owncoder-pi-index-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function seedWorkspace() {
  for (const directory of ["apps/web", "packages/core", "unassigned"]) {
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(join(root, directory, "main.ts"), "export {};\n");
  }
}

const toolCall = (id: string, name: string, args: object) => ({
  id, type: "function" as const, function: { name, arguments: JSON.stringify(args) },
});
const listCall = (path: string, id = path) => toolCall(id, "list_dir", { path });

function stubDraft(finalDraft: unknown, secondRound = [listCall("apps"), listCall("packages"), listCall("unassigned")], verifyEvidence?: (toolReplies: string[]) => void) {
  vi.mocked(chatCompletionStream).mockImplementation(async (_model, messages) => {
    const round = messages.filter(({ role }) => role === "assistant").length;
    if (round >= 2) verifyEvidence?.(messages.filter(({ role }) => role === "tool").map(({ content }) => String(content)));
    const message = round === 0
      ? { role: "assistant", content: null, tool_calls: [listCall(".", "root")] }
      : round === 1
        ? { role: "assistant", content: null, tool_calls: secondRound }
        : { role: "assistant", content: JSON.stringify(finalDraft) };
    return { choices: [{ message }] } as Awaited<ReturnType<typeof chatCompletionStream>>;
  });
}

async function runDraft() {
  const draft = createProjectInformationDraftCoordinator({ workspaceRoot: root, sessionId: "s", turnId: "t" });
  return draft({ model: {} as ModelRef, effectiveInput: "介绍这个项目" });
}

it("生成新骨架章节与四列索引，归一异常标识和分隔符并跳过不合法目录", async () => {
  await seedWorkspace();
  stubDraft({
    workspace: {
      name: "demo",
      overview: ["演示仓库", "依赖方向：apps → packages", PROJECT_INFORMATION_INDEX_HINT],
      stack: ["前端：React 19", "类型：左 | 右"],
      tree: "demo/\n├── apps/      # 前端应用\n└── packages/  # 通用库",
      layers: ["调用流向：apps → packages，禁止反向依赖"],
      style: ["公开类型使用 PascalCase"],
      constraints: ["统一使用 UTF-8"],
    },
    children: [
      { directory: "./apps/", id: "Apps!!", responsibility: "前端 | 界面", profile: { name: "demo-apps", overview: ["Web 入口：web/main.ts"], layers: ["依赖方向：web → packages，禁止反向"], style: ["组件使用 PascalCase"] } },
      { directory: "apps", id: "duplicate", responsibility: "重复点名" },
      { directory: "packages", id: "非法中文标识", responsibility: "通用库" },
      { directory: "unassigned", responsibility: "" },
      { directory: "apps/web", responsibility: "未列出但真实存在的目录" },
      { directory: "/etc", responsibility: "绝对路径" },
      { directory: "../outside", responsibility: "越界路径" },
      { directory: ".", responsibility: "工作区根" },
    ],
  });
  const result = await runDraft();
  expect(result.status, result.reason).toBe("saved");

  const source = await readFile(join(root, PROJECT_INFORMATION_FILE), "utf8");
  expect(source.startsWith(title("demo"))).toBe(true);
  expect(source.match(/^## .+$/gmu)).toEqual([
    "## 概览与依赖方向", "## 技术栈", "## 代码风格 & 命名规范", "## 工程约束（源码实测）", "## 子项目索引",
  ]);
  expect(source).not.toMatch(/更新日期|仓库定位：|完整目录 & 包说明|分层职责（团队红线）|调用流向：apps → packages/u);
  expect(source).toContain("## 概览与依赖方向\n\n- 演示仓库\n- 依赖方向：apps → packages");
  expect(source).toContain("## 技术栈\n\n- 前端：React 19\n- 类型：左 | 右");
  expect(source).toContain(index());
  expect(source.split(PROJECT_INFORMATION_INDEX_HINT)).toHaveLength(2);

  const childSource = await readFile(join(root, childProjectInformationPath("apps")!), "utf8");
  expect(childSource.startsWith(title("demo-apps"))).toBe(true);
  expect(childSource).toContain("- Web 入口：web/main.ts");
  expect(childSource).toContain("## 分层职责（团队红线）\n\n- 依赖方向：web → packages，禁止反向");
  expect(childSource).toContain("## 代码风格 & 命名规范\n\n- 组件使用 PascalCase");
  // 子档目录树来自对 apps 目录的真实 list_dir 探测（模型未给出 tree 时兜底）。
  expect(childSource).toContain("## 完整目录 & 包说明\n\n```\napps/\n└── web/\n```");
  expect(childSource).not.toMatch(/子项目索引|仓库定位：/u);
  expect(await readChildProjectInformation(root, "apps")).toMatchObject({ status: "available" });

  const loaded = await readWorkspaceProjectInformation(root);
  expect(loaded.status).toBe("available");
  if (loaded.status !== "available") return;
  expect(loaded.updatedOn).toBeUndefined();
  expect(loaded.omitted).toBe(false);
  expect(loaded.visibleIndex).toEqual([
    { id: "apps", directory: "apps", responsibility: "前端 ／ 界面", path: childProjectInformationPath("apps") },
    { id: "packages", directory: "packages", responsibility: "通用库", path: childProjectInformationPath("packages") },
    { id: "apps-web", directory: "apps/web", responsibility: "未列出但真实存在的目录", path: childProjectInformationPath("apps/web") },
  ]);
  expect(loaded.text.split(PROJECT_INFORMATION_INDEX_HINT)).toHaveLength(2);
  const rows = source.split(`${indexSeparator}\n`)[1]!.trim().split("\n").map((row) =>
    row.slice(1, -1).split("|").map((cell) => cell.trim().replace(/^`|`$/gu, "")));
  expect(rows).toEqual(loaded.visibleIndex.map(({ id, directory, responsibility, path }) => [id, directory, responsibility, path]));
});

it("多子项目时目录树与分层职责章节只在各子档，根档不输出", async () => {
  await seedWorkspace();
  stubDraft({
    workspace: { overview: ["演示仓库"], tree: "demo/\n└── apps/  # 不应出现在根档", layers: ["根级分层不应出现在根档"] },
    children: [
      { directory: "apps", responsibility: "前端", profile: { tree: "apps/\n└── web/  # Web 应用", layers: ["apps 分层：web 入口不写通用逻辑"] } },
      { directory: "packages", responsibility: "通用库", profile: { tree: "packages/\n└── core/  # 核心库", layers: ["packages 分层：core 不得依赖 apps"] } },
    ],
  });
  expect((await runDraft()).status).toBe("saved");
  const source = await readFile(join(root, PROJECT_INFORMATION_FILE), "utf8");
  expect(source).not.toContain("## 完整目录 & 包说明");
  expect(source).not.toContain("## 分层职责（团队红线）");
  expect(source).not.toContain("不应出现在根档");
  expect(source).not.toContain("仓库定位：");
  expect(source).toContain("## 子项目索引");
  expect(source).toContain(PROJECT_INFORMATION_INDEX_HINT);
  for (const [directory, tree, layer] of [
    ["apps", "apps/\n└── web/  # Web 应用", "apps 分层：web 入口不写通用逻辑"],
    ["packages", "packages/\n└── core/  # 核心库", "packages 分层：core 不得依赖 apps"],
  ] as const) {
    const childSource = await readFile(join(root, childProjectInformationPath(directory)!), "utf8");
    expect(childSource).toContain(`## 完整目录 & 包说明\n\n\`\`\`\n${tree}\n\`\`\``);
    expect(childSource).toContain(`## 分层职责（团队红线）\n\n- ${layer}`);
    expect(childSource).not.toMatch(/子项目索引|仓库定位：/u);
  }
});

it("重复标识为不同目录派生唯一值，重复目录仅保留首条", async () => {
  await seedWorkspace();
  stubDraft({ children: [
    { directory: "apps", id: "same", responsibility: "应用" },
    { directory: "./apps/", id: "dup", responsibility: "重复目录" },
    { directory: "packages", id: "same", responsibility: "库" },
  ] });
  expect((await runDraft()).status).toBe("saved");
  const loaded = await readWorkspaceProjectInformation(root);
  expect(loaded.status).toBe("available");
  if (loaded.status === "available") {
    expect(loaded.visibleIndex.map(({ id, directory }) => [id, directory])).toEqual([["same", "apps"], ["same-2", "packages"]]);
  }
});

it.each([
  { name: "ts-demo", manifest: "package.json", contents: '{"name":"ts-demo","devDependencies":{"typescript":"^5.8.2"}}', stack: "TypeScript 5" },
  { name: "go-demo", manifest: "go.mod", contents: "module example.org/go-demo\n\ngo 1.24\n", stack: "Go 1.24" },
])("读取 $manifest 的实际证据并生成新骨架，零子项目不写索引", async ({ name, manifest, contents, stack }) => {
  await writeFile(join(root, manifest), contents);
  for (const file of ["README.md", "LICENSE", "notes.log"]) await writeFile(join(root, file), "demo\n");
  stubDraft({ workspace: { name, stack: [`工具链：${stack}`], layers: ["分层：入口 → 核心，禁止反向依赖"] } }, [
    toolCall("manifest", "read_file", { path: manifest, offset: 1, limit: 5 }),
  ], (replies) => expect(replies).toContain(
    contents.split("\n").map((line, i) => `${String(i + 1).padStart(4, " ")}|${line}`).join("\n"),
  ));
  const result = await runDraft();
  expect(result.status, result.reason).toBe("saved");
  const source = await readFile(join(root, PROJECT_INFORMATION_FILE), "utf8");
  expect(source.startsWith(title(name))).toBe(true);
  expect(source).toContain("- 工具链：" + stack);
  // 单项目（无子项目）时根档保留分层职责章节。
  expect(source).toContain("## 分层职责（团队红线）\n\n- 分层：入口 → 核心，禁止反向依赖");
  expect(source).not.toMatch(/子项目索引|完整目录 & 包说明|README\.md|LICENSE|notes\.log|仓库定位：/u);
  expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "available", visibleIndex: [] });
});

function stubDraftReplies(...replies: string[]) {
  vi.mocked(chatCompletionStream).mockResolvedValueOnce({
    choices: [{ message: { role: "assistant", tool_calls: [listCall(".", "root")] } }],
  } as Awaited<ReturnType<typeof chatCompletionStream>>);
  for (const content of replies) {
    vi.mocked(chatCompletionStream).mockResolvedValueOnce({
      choices: [{ message: { role: "assistant", content } }],
    } as Awaited<ReturnType<typeof chatCompletionStream>>);
  }
}

it("接受完整代码围栏中的 JSON 草稿，不重试并生成可读的新骨架", async () => {
  await writeFile(join(root, "package.json"), '{"name":"demo"}');
  stubDraftReplies('```json\r\n{"workspace":{"overview":["演示仓库"]}}\r\n```');

  expect(await runDraft()).toMatchObject({ status: "saved" });
  expect(chatCompletionStream).toHaveBeenCalledTimes(2);
  const source = await readFile(join(root, PROJECT_INFORMATION_FILE), "utf8");
  expect(source).toContain("## 概览与依赖方向\n\n- 演示仓库");
  expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "available", visibleIndex: [] });
});

it("首稿 JSON 残缺时复用目录证据，补定稿可以丰富正文", async () => {
  await writeFile(join(root, "package.json"), '{"name":"demo"}');
  stubDraftReplies('{"workspace":', '{"workspace":{"overview":["定稿事实"]}}');

  expect(await runDraft()).toMatchObject({ status: "saved" });
  expect(chatCompletionStream).toHaveBeenCalledTimes(3);
  const [, messages, options] = vi.mocked(chatCompletionStream).mock.calls[2]!;
  expect(options).not.toHaveProperty("tools");
  expect(messages).toContainEqual(expect.objectContaining({ role: "tool", name: "list_dir" }));
  expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "available", text: expect.stringContaining("定稿事实") });
});

it.each([false, true])("定稿不能提供结构化字段时仍按目录证据落盘（补定稿请求失败：%s）", async (retryFails) => {
  await writeFile(join(root, "package.json"), '{"name":"demo"}');
  if (retryFails) {
    stubDraftReplies('{"workspace":');
    vi.mocked(chatCompletionStream).mockRejectedValueOnce(new Error("补定稿请求失败"));
  } else {
    stubDraftReplies("先说明，再给出草稿：{}", "```json\n[]\n```");
  }

  const result = await runDraft();
  expect(result).toMatchObject({ status: "saved", created: [PROJECT_INFORMATION_FILE] });
  expect(result.reason ?? "").not.toContain("模型未返回可校验的草稿格式");
  expect(chatCompletionStream).toHaveBeenCalledTimes(3);
  const source = await readFile(join(root, PROJECT_INFORMATION_FILE), "utf8");
  expect(source.startsWith(title(root.split(/[\\/]/u).at(-1)!))).toBe(true);
  expect(source).toContain("## 完整目录 & 包说明");
  expect(source).toMatch(/└── package\.json/u);
  expect(source).not.toContain("仓库定位：");
  expect(source).not.toContain("先说明，再给出草稿");
});

it.each([false, true])("首次生成时子档失败不阻止其他档案，重新起草也不重试该子档（目标目录被占用：%s）", async (blocked) => {
  await seedWorkspace();
  stubDraft({ workspace: { overview: ["演示仓库"] }, children: [
    { directory: "apps", responsibility: "前端" }, { directory: "packages", responsibility: "公共库" },
  ] });
  const publish = vi.spyOn(projectInformation, "createProjectInformationFile");
  const blockedParent = join(root, ".owncoder", "projects", "apps");
  if (blocked) {
    await mkdir(join(root, ".owncoder", "projects"), { recursive: true });
    await writeFile(blockedParent, "占用子档目录");
  } else {
    publish.mockRejectedValueOnce(new Error("无法发布子档"));
  }
  const appsPath = childProjectInformationPath("apps")!;
  const packagesPath = childProjectInformationPath("packages")!;
  await expect(runDraft()).resolves.toMatchObject({ status: "saved", created: [packagesPath, PROJECT_INFORMATION_FILE] });
  expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "available", visibleIndex: expect.arrayContaining([
    expect.objectContaining({ path: appsPath }), expect.objectContaining({ path: packagesPath }),
  ]) });
  if (blocked) await rm(blockedParent);
  await expect(readFile(join(root, appsPath))).rejects.toMatchObject({ code: "ENOENT" });

  await rm(join(root, PROJECT_INFORMATION_FILE));
  publish.mockClear();
  await expect(runDraft()).resolves.toMatchObject({ status: "saved", created: [PROJECT_INFORMATION_FILE] });
  expect(publish).toHaveBeenCalledOnce();
  await expect(readFile(join(root, appsPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("首次发布及更新均原样保存非模板正文，非派生路径不进入可操作索引", async () => {
  const discovered = await discoverProjectInformationDraftSources(root, []);
  if ("status" in discovered) throw new Error(discovered.reason);
  const source = "自定义标题\n\n## 构建与环境红线\n| 自定义 | 分隔 | 多余列 |\n\n## 概览与依赖方向\n自由正文\n";
  expect(await createProjectInformationFile(root, discovered.root, source)).toBe(PROJECT_INFORMATION_FILE);
  const version = await readProjectInformationVersion(root);
  if ("status" in version) throw new Error(version.reason);
  expect(version.source).toBe(source);
  const updated = `${source}\n${index("| apps | apps | 应用 | apps/README.md |", "| bad | 少列 |")}\n`;
  expect(await updateProjectInformationFile(root, version, updated)).toBe(PROJECT_INFORMATION_FILE);
  expect(await readFile(join(root, PROJECT_INFORMATION_FILE), "utf8")).toBe(updated);
  const loaded = await readWorkspaceProjectInformation(root);
  expect(loaded).toMatchObject({ status: "available", visibleIndex: [], text: expect.stringContaining(updated.trim()) });
});

it("旧 v2 总档与子档只读：不覆盖、不起草，维护不改原文", async () => {
  await seedWorkspace();
  const childPath = childProjectInformationPath("apps")!;
  await mkdir(join(root, ".owncoder", "projects", "apps"), { recursive: true });
  const child = "# 项目架构文档 v2\n更新日期: 2024-01-01\n## 1. 项目概述\n- 应用\n- 拟议：不可注入\n";
  const workspace = `# 项目架构文档 v2\n更新日期: 2024-01-01\n## 1. 项目概述\n- 旧档\n## 子项目索引\n- apps | 应用 | apps | 前端 | 修改界面时 | ${childPath}\n`;
  const target = join(root, PROJECT_INFORMATION_FILE);
  await writeFile(target, workspace);
  await writeFile(join(root, childPath), child);
  expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "available", updatedOn: "2024-01-01",
    visibleIndex: [{ id: "apps", directory: "apps", responsibility: "前端", path: childPath }] });
  const loaded = await readChildProjectInformation(root, "apps");
  expect(loaded).toMatchObject({ status: "available", updatedOn: "2024-01-01" });
  if (loaded.status === "available") {
    expect(loaded.text).toContain("- 应用");
    expect(loaded.text).not.toContain("不可注入");
  }
  const version = await readProjectInformationVersion(root);
  if ("status" in version) throw new Error(version.reason);
  await expect(updateProjectInformationFile(root, version, "替换正文")).rejects.toThrow("旧版项目信息仅可读取");
  expect((await runDraft()).status).toBe("skipped");
  const changes = new ProjectInformationChanges(root);
  await addFiles(changes, ["build.config.ts"]);
  await maintainProjectInformation({ workspaceRoot: root, sessionId: "s", turnId: "t", askUser: async () => "" },
    {} as ModelRef, "更新构建配置", changes);
  expect(chatCompletionStream).not.toHaveBeenCalled();
  expect(await readFile(target, "utf8")).toBe(workspace);
  expect(await readFile(join(root, childPath), "utf8")).toBe(child);
});

it("非标准旧 v2 仍可读并保留原文，不触发起草", async () => {
  await mkdir(join(root, ".owncoder"));
  const target = join(root, PROJECT_INFORMATION_FILE);
  const source = "# 项目架构文档 v2\n自定义旧档正文\n## 子项目索引\n- 少列 | 无法定位\n";
  await writeFile(target, source);
  expect(await runDraft()).toMatchObject({ status: "skipped" });
  expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "available", legacy: true,
    text: expect.stringContaining("自定义旧档正文"), visibleIndex: [] });
  expect(await readFile(target, "utf8")).toBe(source);
  expect(chatCompletionStream).not.toHaveBeenCalled();
});

async function addFiles(changes: ProjectInformationChanges, files: string[]) {
  for (const file of files) {
    const contents = "export {};\n";
    await changes.before(file);
    await writeFile(join(root, file), contents);
    changes.after(file, contents);
  }
}

it.each([false, true])("维护按序补齐概览与技术栈清单，并追加四列索引（已有技术栈：%s）", async (hasStack) => {
  await seedWorkspace();
  await mkdir(join(root, ".owncoder", "projects", "packages"), { recursive: true });
  const target = join(root, PROJECT_INFORMATION_FILE);
  const originalRow = "- 运行环境：Node 22";
  const stack = hasStack ? `\n## 技术栈\n\n${originalRow}\n` : "";
  const apps = indexRow("apps", "apps", "前端");
  await writeFile(target, `# 自定义项目标题\n\n保留自定义正文。\n${stack}\n## 工程约束（源码实测）\n\n- UTF-8\n\n${index(apps)}\n`);
  await writeFile(join(root, childProjectInformationPath("packages")!), `${title("库")}\n## 概览与依赖方向\n\n- 通用能力\n`);
  const changes = new ProjectInformationChanges(root);
  await addFiles(changes, ["build.config.ts", "packages/build.config.ts"]);
  vi.mocked(chatCompletionStream).mockResolvedValue({
    choices: [{ message: { content: `\`\`\`json\n${JSON.stringify({ updates: [null, { directory: "", locations: [null, "build.config.ts", "build.config.ts：构建配置入口"],
      stack: [{ detail: "缺少范畴" }, { category: "语言", detail: "使用 TypeScript 5" }],
      commands: "不适用的字段", addIndexes: [{ id: "packages", directory: "packages", responsibility: "通用能力" }],
    }] })}\n\`\`\`` } }],
  } as Awaited<ReturnType<typeof chatCompletionStream>>);
  await maintainProjectInformation({ workspaceRoot: root, sessionId: "s", turnId: "t", askUser: async () => "" },
    {} as ModelRef, "更新构建配置：使用 TypeScript 5", changes);
  const source = await readFile(target, "utf8");
  expect(source.match(/^## .+$/gmu)).toEqual(["## 概览与依赖方向", "## 技术栈", "## 工程约束（源码实测）", "## 子项目索引"]);
  expect(source).toContain("# 自定义项目标题\n\n保留自定义正文。");
  expect(source).toContain("- build.config.ts：构建配置入口");
  expect(source).not.toContain("仓库定位：");
  expect(source).not.toMatch(/^- build\.config\.ts$/mu);
  expect(source).toContain(`## 技术栈\n\n${hasStack ? `${originalRow}\n` : ""}- 语言：使用 TypeScript 5`);
  expect(source).toContain(index(apps, indexRow("packages", "packages", "通用能力")));
  expect(await readWorkspaceProjectInformation(root)).toMatchObject({ status: "available" });
});
