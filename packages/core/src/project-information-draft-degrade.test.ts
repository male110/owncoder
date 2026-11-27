import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCompletion } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import { PROJECT_INFORMATION_PENDING_SECTION } from "./project-information.ts";

vi.mock("@owncoder/llm", async (original) => ({ ...await original<typeof import("@owncoder/llm")>(), chatCompletion: vi.fn() }));

const ENV_KEYS = [
  "OWNCODER_PROJECT_INFORMATION_RENDERED_BYTES",
  "OWNCODER_PROJECT_INFORMATION_LINES",
  "OWNCODER_PROJECT_INFORMATION_FILE_BYTES",
  "OWNCODER_CHILD_PROJECT_INFORMATION_RENDERED_BYTES",
  "OWNCODER_CHILD_PROJECT_INFORMATION_LINES",
] as const;
const ORIGINAL = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), "owncoder-pi-degrade-"));
  await writeFile(join(root, "README.md"), "# demo\n");
  for (const directory of ["apps/web", "packages/core"]) {
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(join(root, directory, "main.ts"), "export {};\n");
    await writeFile(join(root, directory, "package.json"), JSON.stringify({ name: `@demo/${directory}`, description: "演示模块" }));
  }
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    const value = ORIGINAL[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const listCall = (id: string, path: string) => ({
  id, type: "function" as const, function: { name: "list_dir", arguments: JSON.stringify({ path }) },
});

/** stub 模型：列根目录 → 列两个子目录 → 返回草稿 JSON（章节条目按 entries 条数放大）。 */
function stubDraft(entries: number) {
  const long = Array.from({ length: entries }, (_, i) => `条目${i}：${"说明文字".repeat(20)}`);
  vi.mocked(chatCompletion).mockImplementation(async (_model, messages) => {
    const round = messages.filter(({ role }) => role === "assistant").length;
    const content = round === 0 ? null : round === 1 ? null : JSON.stringify({
      workspace: { speedview: { 项目名称: "demo" }, overview: long, stack: long, style: long, config: long },
      facts: [{ entry: "README.md" }],
      children: [{ directory: "apps/web", id: "web", name: "web", responsibility: "前端", whenToRead: "改前端时",
        profile: { overview: long } }],
    });
    const toolCalls = round === 0 ? [listCall("root", ".")] : round === 1 ? [listCall("apps", "apps/web"), listCall("packages", "packages/core")] : undefined;
    const message = toolCalls ? { role: "assistant", content: null, tool_calls: toolCalls } : { role: "assistant", content };
    return { choices: [{ message }] } as Awaited<ReturnType<typeof chatCompletion>>;
  });
}

async function runDraft() {
  const draft = createProjectInformationDraftCoordinator({ workspaceRoot: root, sessionId: "s", turnId: "t" });
  return await draft({ model: {} as ModelRef, effectiveInput: "介绍这个项目" });
}

it("默认不限量：远超旧预算的草稿完整落盘，不写待补充哨兵也不标注省略", async () => {
  stubDraft(300);
  const result = await runDraft();
  expect(result.status, result.reason ?? "saved").toBe("saved");
  const source = await readFile(join(root, ".owncoder", "project-information.md"), "utf8");
  expect(Buffer.byteLength(source)).toBeGreaterThan(64 * 1024);
  expect(source.split("\n").length).toBeGreaterThan(1024);
  expect(source).not.toContain(`## ${PROJECT_INFORMATION_PENDING_SECTION}`);
  expect(source).not.toContain("部分条目因预算限制已省略");
  // 每个章节的条目全部保留，未做整节裁剪。
  expect((source.match(/^- 条目0：/gmu) ?? []).length).toBeGreaterThan(0);
  expect((source.match(/^- 条目299：/gmu) ?? []).length).toBeGreaterThan(0);
});

it("渲染侧不再省略条目：即便主动把 renderedBytes 压到极小，注入文本仍完整", async () => {
  process.env.OWNCODER_PROJECT_INFORMATION_RENDERED_BYTES = "512";
  stubDraft(40);
  const result = await runDraft();
  expect(result.status, result.reason ?? "saved").toBe("saved");
  const source = await readFile(join(root, ".owncoder", "project-information.md"), "utf8");
  expect(source).not.toContain(`## ${PROJECT_INFORMATION_PENDING_SECTION}`);
  for (const line of source.split("\n")) {
    if (line.startsWith("- 条目")) expect(line).toMatch(/^- 条目\d+：(?:说明文字)+$/u);
  }
});

it("用户主动设 lines 上限时仍按上限拒绝，但不裁剪正文：子档被跳过而总档照常落盘", async () => {
  process.env.OWNCODER_CHILD_PROJECT_INFORMATION_LINES = "6";
  stubDraft(30);
  const result = await runDraft();
  expect(result.status, result.reason ?? "saved").toBe("saved");
  expect(result.created).toContain(".owncoder/project-information.md");
  const workspaceFile = await readFile(join(root, ".owncoder", "project-information.md"), "utf8");
  expect(workspaceFile).toContain("# 项目架构文档 v2");
  expect(workspaceFile).not.toContain(`## ${PROJECT_INFORMATION_PENDING_SECTION}`);
  // 子档因用户设的行数上限格式非法而跳过，不影响总档。
  const children = await readdir(join(root, ".owncoder", "projects"), { recursive: true }).catch(() => []);
  expect(children.filter((entry) => String(entry).endsWith(".md"))).toEqual([]);
});
