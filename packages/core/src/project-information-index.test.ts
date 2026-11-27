import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCompletion } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import { maintainProjectInformation, ProjectInformationChanges } from "./project-information-maintenance.ts";
import {
  childProjectInformationPath,
  PROJECT_INFORMATION_FILE,
  PROJECT_INFORMATION_INDEX_HINT,
  PROJECT_INFORMATION_INDEX_LEGEND,
  readWorkspaceProjectInformation,
  validateProjectInformation,
} from "./project-information.ts";

vi.mock("@owncoder/llm", async (original) => ({ ...await original<typeof import("@owncoder/llm")>(), chatCompletion: vi.fn() }));

let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), "owncoder-pi-index-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 构造真实目录证据：根 + apps/web/packages/core，各含一个普通源码文件。 */
async function seedWorkspace() {
  await writeFile(join(root, "README.md"), "# demo\n");
  for (const directory of ["apps/web", "packages/core"]) {
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(join(root, directory, "main.ts"), "export {};\n");
  }
}

const listCall = (id: string, path: string) => ({
  id, type: "function" as const, function: { name: "list_dir", arguments: JSON.stringify({ path }) },
});

/** stub 模型：第 1 轮列根目录，第 2 轮列两个子项目目录，第 3 轮返回给定草稿 JSON。 */
function stubDraft(finalDraft: unknown) {
  vi.mocked(chatCompletion).mockImplementation(async (_model, messages) => {
    const round = messages.filter(({ role }) => role === "assistant").length;
    const message = round === 0
      ? { role: "assistant", content: null, tool_calls: [listCall("root", ".")] }
      : round === 1
        ? { role: "assistant", content: null, tool_calls: [listCall("apps", "apps"), listCall("packages", "packages")] }
        : { role: "assistant", content: JSON.stringify(finalDraft) };
    return { choices: [{ message }] } as Awaited<ReturnType<typeof chatCompletion>>;
  });
}

async function runDraft() {
  const draft = createProjectInformationDraftCoordinator({ workspaceRoot: root, sessionId: "s", turnId: "t" });
  return draft({ model: {} as ModelRef, effectiveInput: "介绍这个项目" });
}

it("模型索引字段异常（大写/中文/超长 id、空字段、含 |、重复目录、非法目录）时总档仍通过校验", async () => {
  await seedWorkspace();
  await mkdir(join(root, "packages", "src", "main", "java", "com", "example", "controller"), { recursive: true });
  await mkdir(join(root, "packages", "src", "main", "java", "com", "example", "service"), { recursive: true });
  await writeFile(join(root, "packages", "pom.xml"), "<project><artifactId>demo-lib</artifactId></project>\n");
  stubDraft({
    workspace: {
      speedview: { 项目名称: "demo", 项目类型: "多包仓库（分层架构）", 核心技术栈: "TypeScript / React 19",
        核心受众: "开发者", 架构风格: "分层架构" },
      overview: ["演示仓库", "依赖方向：apps → packages", PROJECT_INFORMATION_INDEX_HINT],
      stack: ["前端：React 19.0.0"],
      structure: ["依赖方向：apps → packages"],
    },
    facts: [{ entry: "README.md" }],
    children: [
      { directory: "./apps/", id: "Apps!!", name: "", responsibility: "前端 | 界面", whenToRead: "",
        profile: { overview: ["apps 分组"], directoryNotes: [{ path: "web", note: "Web 入口" }],
          structure: ["依赖方向：apps → packages"] } },
      { directory: "apps", id: "apps", profile: { overview: ["重复点名，应被去重"] } },
      { directory: "packages", id: "这是一段完全非法的中文超长标识符这是一段完全非法的中文超长标识符",
        name: "packages", responsibility: "", whenToRead: "涉及包时", profile: { overview: ["packages 分组"] } },
      { directory: "/etc", id: "abs", profile: { overview: ["绝对路径应被忽略"] } },
      { directory: "../outside", id: "esc", profile: { overview: ["越界路径应被忽略"] } },
      { directory: ".", id: "root", profile: { overview: ["仓库根应被忽略"] } },
    ],
  });
  const result = await runDraft();
  expect(result.status).toBe("saved");

  const source = await readFile(join(root, PROJECT_INFORMATION_FILE), "utf8");
  expect(source).not.toContain("## 3. 完整目录 & 包说明");
  expect(source).toContain("- 项目类型：多包仓库（分层架构）\n- 核心技术栈：TypeScript / React 19\n");
  expect(source).not.toMatch(/^- (?:核心受众|架构风格)：/mu);
  expect(source.split(PROJECT_INFORMATION_INDEX_HINT)).toHaveLength(2);
  expect(source).toContain("## 1. 项目概述\n- 演示仓库\n- 依赖方向：apps → packages\n## 2. 技术栈\n- 前端：React 19.0.0");
  expect(validateProjectInformation(source, "workspace").status).toBe("available");
  const childSource = await readFile(join(root, childProjectInformationPath("apps")!), "utf8");
  expect(childSource).toContain("## 3. 完整目录 & 包说明\n- 目录树（仅列源码相关目录）：\n- .\n- └── web/  # Web 入口\n- 依赖方向：apps → packages");
  expect(childSource).not.toContain(PROJECT_INFORMATION_INDEX_HINT);
  const mavenChildSource = await readFile(join(root, childProjectInformationPath("packages")!), "utf8");
  expect(mavenChildSource).toContain("## 3. 完整目录 & 包说明");
  expect(mavenChildSource).toContain("controller/  # 接收 HTTP 请求");
  expect(mavenChildSource).toContain("service/  # 业务逻辑");
  const snapshot = readWorkspaceProjectInformation(root);
  const loaded = await snapshot;
  expect(loaded.status).toBe("available");
  if (loaded.status !== "available") return;
  expect(loaded.omitted).toBe(false);

  // 重复目录只保留首条；非法目录（绝对路径/.. /仓库根）不进入索引。
  expect(loaded.visibleIndex.map(({ directory }) => directory)).toEqual(["apps", "packages"]);
  for (const entry of loaded.visibleIndex) {
    expect(entry.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,31}$/u);
    expect(entry.path).toBe(childProjectInformationPath(entry.directory));
    expect(entry.name).toBeTruthy();
    expect(entry.responsibility).toBeTruthy();
    expect(entry.whenToRead).toBeTruthy();
  }
  // 含分隔符的职责被清洗，不破坏六段结构。
  expect(loaded.visibleIndex[0]!.responsibility).not.toContain("|");

  // 文件和注入文本均保留列顺序与唯一下钻提示，索引条目固定六段。
  expect(PROJECT_INFORMATION_INDEX_LEGEND).toBe("列顺序：标识 | 名称 | 子项目目录 | 职责 | 阅读时机 | 子项目文档路径");
  const lines = source.split("\n");
  const indexStart = lines.indexOf("## 子项目索引");
  expect(indexStart).toBeGreaterThan(0);
  // 索引章内、索引行之前给出读取子项目文档的提示句。
  expect(lines.slice(indexStart + 1, indexStart + 3)).toEqual([
    `- ${PROJECT_INFORMATION_INDEX_LEGEND}`, `- ${PROJECT_INFORMATION_INDEX_HINT}`,
  ]);
  expect(loaded.text.split(PROJECT_INFORMATION_INDEX_HINT)).toHaveLength(2);
  const rows = lines.slice(indexStart + 3).filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).split("|").map((field) => field.trim()));
  expect(rows).toHaveLength(2);
  for (const [i, fields] of rows.entries()) {
    expect(fields).toHaveLength(6);
    expect(fields[2]).toBe(loaded.visibleIndex[i]!.directory);
    expect(fields[5]).toBe(childProjectInformationPath(fields[2]!));
  }
});

it("已存在但索引非法的旧总档不被覆盖：起草失败并透传旧档校验原因（第 N 行索引报错的真实来源之一）", async () => {
  await seedWorkspace();
  const target = join(root, PROJECT_INFORMATION_FILE);
  await mkdir(join(root, ".owncoder"), { recursive: true });
  // 第 5 行索引 id 含大写且目录重复，validateProjectInformation 必然拒绝。
  await writeFile(target, "# 项目架构文档 v2\n更新日期: 2024-01-01\n## 1. 项目概述\n- 旧档\n## 子项目索引\n- BAD_ID | x | apps | r | w | .owncoder/projects/apps/project-information.md\n- other | y | apps | r | w | .owncoder/projects/apps/project-information.md\n");
  stubDraft({ workspace: { overview: ["新草稿"] }, facts: [{ entry: "README.md" }] });
  const before = await readFile(target, "utf8");
  const result = await runDraft();
  expect(result.status).toBe("failed");
  expect(result.reason).toMatch(/第 \d+ 行的子项目索引不完整、路径无效或重复/u);
  expect(await readFile(target, "utf8")).toBe(before);
  expect(chatCompletion).not.toHaveBeenCalled();
});

it.each([0, 1])("%i 个子项目时总档仍保留第 3 章并过滤根级散项", async (childCount) => {
  await seedWorkspace();
  for (const directory of ["images", "logs", "custom-service"]) await mkdir(join(root, directory));
  for (const file of ["LICENSE", "Jenkinsfile", "Untitled"]) await writeFile(join(root, file), "demo\n");
  await writeFile(join(root, "pom.xml"), "<project><artifactId>demo</artifactId></project>\n");
  await writeFile(join(root, "custom-service", "pom.xml"),
    "<project><artifactId>custom-service</artifactId><description>服务模块</description></project>\n");
  stubDraft({
    workspace: { overview: ["演示仓库"] },
    facts: [{ entry: "README.md" }],
    children: childCount ? [{ directory: "apps", id: "apps", profile: { overview: ["应用子项目"] } }] : [],
  });
  const result = await runDraft();
  expect(result.status, result.reason).toBe("saved");
  const source = await readFile(join(root, PROJECT_INFORMATION_FILE), "utf8");
  expect(source).toContain("## 3. 完整目录 & 包说明\n- 目录树（仅列源码相关目录）：");
  expect(source).toContain("apps/");
  expect(source).toContain("custom-service/  # 服务模块");
  expect(source).not.toMatch(/README\.md|LICENSE|Jenkinsfile|Untitled|pom\.xml|images\/|logs\//u);
  const snapshot = validateProjectInformation(source, "workspace");
  expect(snapshot.status).toBe("available");
  if (snapshot.status === "available") expect(snapshot.visibleIndex.map(({ directory }) => directory)).toEqual(childCount ? ["apps"] : []);
});

it("维护多子项目总档时，新增全局定位按序写入概述而不恢复第 3 章", async () => {
  await mkdir(join(root, ".owncoder"));
  const target = join(root, PROJECT_INFORMATION_FILE);
  await writeFile(target, ["# 项目架构文档 v2", "更新日期: 2024-01-01", "## 2. 技术栈", "- TypeScript",
    "## 子项目索引", "- apps | 应用 | apps | 前端 | 修改界面时 | .owncoder/projects/apps/project-information.md",
    "- packages | 库 | packages | 通用能力 | 修改库时 | .owncoder/projects/packages/project-information.md", ""].join("\n"));
  const changes = new ProjectInformationChanges(root);
  const file = "build.config.ts";
  const content = "export {};\n";
  await changes.before(file);
  await writeFile(join(root, file), content);
  changes.after(file, content);
  vi.mocked(chatCompletion).mockResolvedValue({
    choices: [{ message: { content: JSON.stringify({ updates: [{ directory: "", locations: [file] }] }) } }],
  } as Awaited<ReturnType<typeof chatCompletion>>);
  await maintainProjectInformation({ workspaceRoot: root, sessionId: "s", turnId: "t", askUser: async () => "" },
    {} as ModelRef, "更新构建配置", changes);
  const source = await readFile(target, "utf8");
  expect(source).toContain("## 1. 项目概述\n- 仓库定位：build.config.ts\n## 2. 技术栈");
  expect(source).not.toContain("## 3. 完整目录 & 包说明");
  expect(validateProjectInformation(source, "workspace").status).toBe("available");
});

it("同一目录大小写或 ./ 前缀重复点名只保留首条，id 冲突自动派生唯一标识", async () => {
  await seedWorkspace();
  stubDraft({
    workspace: { overview: ["演示仓库"] },
    facts: [{ entry: "README.md" }],
    children: [
      { directory: "apps", id: "same", profile: { overview: ["apps 分组"] } },
      { directory: "./apps/", id: "same", profile: { overview: ["大小写/前缀变体重复"] } },
      { directory: "packages", id: "same", profile: { overview: ["packages 分组"] } },
    ],
  });
  const result = await runDraft();
  expect(result.status).toBe("saved");
  const loaded = await readWorkspaceProjectInformation(root);
  expect(loaded.status).toBe("available");
  if (loaded.status !== "available") return;
  expect(loaded.visibleIndex.map(({ directory }) => directory)).toEqual(["apps", "packages"]);
  const ids = loaded.visibleIndex.map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
});
