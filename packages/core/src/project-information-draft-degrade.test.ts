import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCompletionStream } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import {
  childProjectInformationPath,
  PROJECT_INFORMATION_FILE,
  PROJECT_INFORMATION_PENDING_SECTION,
  readChildProjectInformation,
  readWorkspaceProjectInformation,
} from "./project-information.ts";

vi.mock("@owncoder/llm", async (original) => ({ ...await original<typeof import("@owncoder/llm")>(), chatCompletionStream: vi.fn() }));

let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), "owncoder-pi-degrade-"));
  await mkdir(join(root, "apps", "web"), { recursive: true });
  await writeFile(join(root, "apps", "web", "main.ts"), "export {};\n");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const listCall = (id: string, path: string) => ({
  id, type: "function" as const, function: { name: "list_dir", arguments: JSON.stringify({ path }) },
});

function stubDraft(entries: string[]) {
  vi.mocked(chatCompletionStream).mockImplementation(async (_model, messages) => {
    const round = messages.filter(({ role }) => role === "assistant").length;
    const calls = round === 0 ? [listCall("root", ".")] : round === 1 ? [listCall("apps", "apps/web")] : undefined;
    const message = calls ? { role: "assistant", content: null, tool_calls: calls } : { role: "assistant", content: JSON.stringify({
      workspace: { name: "demo", overview: entries, stack: entries, layers: entries, style: entries, constraints: entries },
      children: [{ directory: "apps/web", id: "web", responsibility: "前端", profile: { overview: entries } }],
    }) };
    return { choices: [{ message }] } as Awaited<ReturnType<typeof chatCompletionStream>>;
  });
}

it.each([false, true])("大草稿的总档和子档完整保存与读取，不输出历史哨兵（设旧渲染预算：%s）", async (setRenderBudget) => {
  if (setRenderBudget) {
    vi.stubEnv("OWNCODER_PROJECT_INFORMATION_RENDERED_BYTES", "512");
    vi.stubEnv("OWNCODER_CHILD_PROJECT_INFORMATION_RENDERED_BYTES", "512");
  }
  const entries = Array.from({ length: 300 }, (_, i) => `条目${i}：${"说明文字".repeat(20)}`);
  stubDraft(entries);
  const draft = createProjectInformationDraftCoordinator({ workspaceRoot: root, sessionId: "s", turnId: "t" });
  const result = await draft({ model: {} as ModelRef, effectiveInput: "介绍这个项目" });
  expect(result.status, result.reason).toBe("saved");
  const childPath = childProjectInformationPath("apps/web")!;
  expect(result.created).toEqual([childPath, PROJECT_INFORMATION_FILE]);
  const sections = new Map([
    ["概览与依赖方向", entries.map((entry) => `- ${entry}`)],
    ["技术栈", entries.map((entry) => `- ${entry}`)],
    ["代码风格 & 命名规范", entries.map((entry) => `- ${entry}`)],
    ["工程约束（源码实测）", entries.map((entry) => `- ${entry}`)],
  ]);
  const workspace = await readWorkspaceProjectInformation(root);
  const child = await readChildProjectInformation(root, "apps/web");
  expect(workspace).toMatchObject({ status: "available", omitted: false });
  expect(child).toMatchObject({ status: "available", omitted: false });
  if (workspace.status !== "available" || child.status !== "available") return;
  // 有子项目时目录树与分层职责章节只在子档：目录树来自对 apps/web 的真实探测；总档不输出这两个章节（模型给出的根档 layers 被丢弃）。
  expect(workspace.text).not.toContain("## 完整目录 & 包说明");
  expect(workspace.text).not.toContain("## 分层职责（团队红线）");
  expect(child.text).toContain("## 完整目录 & 包说明\n\n```\nweb/\n└── main.ts\n```");
  for (const [text, expected] of [
    [await readFile(join(root, PROJECT_INFORMATION_FILE), "utf8"), sections],
    [workspace.text, sections],
    [await readFile(join(root, childPath), "utf8"), new Map([["概览与依赖方向", sections.get("概览与依赖方向")!]])],
    [child.text, new Map([["概览与依赖方向", sections.get("概览与依赖方向")!]])],
  ] as const) {
    expect(text).not.toContain(PROJECT_INFORMATION_PENDING_SECTION);
    for (const [heading, rows] of expected) {
      const section = text.split(`## ${heading}\n\n`)[1]?.split(/\n\n## |\n【项目信息结束】/u)[0]?.trimEnd();
      expect(section?.split("\n")).toEqual(rows);
    }
  }
});
