import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCompletion } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import {
  childProjectInformationPath,
  PROJECT_INFORMATION_FILE,
  PROJECT_INFORMATION_INDEX_LEGEND,
  readWorkspaceProjectInformation,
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
  stubDraft({
    workspace: { overview: ["演示仓库"] },
    facts: [{ entry: "README.md" }],
    children: [
      { directory: "./apps/", id: "Apps!!", name: "", responsibility: "前端 | 界面", whenToRead: "",
        profile: { overview: ["apps 分组"] } },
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

  // 文件中的索引行：六段条目，列顺序与 INDEX_LEGEND 一致（标识|名称|目录|职责|阅读时机|路径）；
  // 列顺序说明由注入渲染统一输出，文件里可省略。
  expect(PROJECT_INFORMATION_INDEX_LEGEND).toBe("列顺序：标识 | 名称 | 子项目目录 | 职责 | 阅读时机 | 子项目文档路径");
  const lines = source.split("\n");
  const indexStart = lines.indexOf("## 子项目索引");
  expect(indexStart).toBeGreaterThan(0);
  const rows = lines.slice(indexStart + 1).filter((line) => line.startsWith("- ") && line !== `- ${PROJECT_INFORMATION_INDEX_LEGEND}`)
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
