import { access, link, mkdir, mkdtemp, open, opendir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatCompletion, type ChatMessage, type ToolCall } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskUserRequest } from "./harness/tools/types.ts";
import { DRAFT_EXPLORATION_LIMITS as limits } from "./project-information-draft-exploration.ts";
import { PROJECT_INFORMATION_DRAFT_LIMITS as draftLimits, createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import { PROJECT_INFORMATION_FILE, validateProjectInformation } from "./project-information.ts";

vi.mock("@owncoder/llm", () => ({ chatCompletion: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, link: vi.fn(fs.link), open: vi.fn(fs.open), opendir: vi.fn(fs.opendir) };
});

let workspaceRoot: string;
const model = {} as ModelRef;
const goal = "建立离线记账项目";
const draftRequest = { model, effectiveInput: `${goal}\n首阶段可以新增账目\n使用 TypeScript\n源码放在 src` };
const approve = async (request: AskUserRequest) => request.options[0]!.value;
const coordinator = (askUser?: (request: AskUserRequest) => Promise<string>, signal?: AbortSignal) =>
  createProjectInformationDraftCoordinator({ workspaceRoot, sessionId: "session-a", turnId: "turn-1", askUser, signal });
const target = () => join(workspaceRoot, PROJECT_INFORMATION_FILE);
/** 探索工具 read_file 的打开次数：排除落盘时以 wx 创建临时文件的 open。 */
const readOpens = () => vi.mocked(open).mock.calls.filter(([, flags]) => flags !== "wx");
const complete = vi.mocked(chatCompletion);
const respond = (content: string | null, tool_calls?: ToolCall[]): Awaited<ReturnType<typeof chatCompletion>> => ({
  choices: [{ message: { role: "assistant", content, tool_calls } }],
});
const call = (id: string, name: string, args: unknown): ToolCall => ({
  id, type: "function", function: { name, arguments: JSON.stringify(args) },
});
const list = (path = ".", id = "root") => call(id, "list_dir", { path });
const read = (path: string, id: string, offset = 1, limit = 10) => call(id, "read_file", { path, offset, limit });

function paired(messages: ChatMessage[], expected: ToolCall[]) {
  const replies = messages.filter(({ role }) => role === "tool").slice(-expected.length);
  expect(replies.map(({ tool_call_id }) => tool_call_id)).toEqual(expected.map(({ id }) => id));
  const assistant = messages[messages.indexOf(replies[0]!) - 1];
  expect(assistant?.role).toBe("assistant");
  expect(assistant?.content).toBeUndefined();
  expect(assistant?.tool_calls).toEqual(expected.map((tool, i) => ({ ...tool,
    function: { ...tool.function, arguments: replies[i]?.is_error ? "{}" : tool.function.arguments },
  })));
  expect(replies.map(({ name }) => name)).toEqual(expected.map(({ function: fn }) => fn.name));
  expect(replies.every(({ is_error }) => typeof is_error === "boolean")).toBe(true);
  return replies;
}

function modelOutput(output: object, batches: ToolCall[][] = [], inspect?: (messages: ChatMessage[]) => void) {
  const steps = [[list()], ...batches];
  complete.mockImplementation(async (_model, messages, opts) => {
    expect(opts?.purpose).toBe("project_information_draft");
    expect(opts?.tools?.map(({ function: fn }) => fn.name)).toEqual(["list_dir", "read_file"]);
    const round = messages.filter(({ role }) => role === "assistant").length;
    if (round) expect(paired(messages, steps[round - 1]!).map(({ is_error }) => is_error)).toEqual(steps[round - 1]!.map(() => false));
    if (round < steps.length) return respond(null, steps[round]);
    inspect?.(messages);
    return respond(JSON.stringify(output));
  });
}
const childDraft = {
  directory: "apps/ui", id: "ui", name: "界面", responsibility: "处理账目表单", whenToRead: "修改界面时", facts: [{ entry: "form.ts" }],
};

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), "owncoder-project-draft-"));
  vi.resetAllMocks();
  modelOutput({});
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(workspaceRoot, { recursive: true, force: true });
});

async function addChild() {
  await mkdir(join(workspaceRoot, "apps/ui"), { recursive: true });
  await writeFile(join(workspaceRoot, "apps/ui/form.ts"), "export {};\n");
  modelOutput({ children: [childDraft] }, [[list("apps", "apps"), list("apps/ui", "ui")]]);
}

async function expectMissing() {
  await expect(readFile(target(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
}

function steps(...responses: Array<Awaited<ReturnType<typeof chatCompletion>> | (() => Promise<Awaited<ReturnType<typeof chatCompletion>>>)>) {
  complete.mockImplementation(async () => { throw new Error("模型调用次数超出脚本"); });
  for (const response of responses) {
    if (typeof response === "function") complete.mockImplementationOnce(response);
    else complete.mockResolvedValueOnce(response);
  }
}

function toolResults(modelCall: number, batch: ToolCall[]) {
  return paired(complete.mock.calls[modelCall - 1]![1], batch);
}

async function linkOrSkip(context: { skip: (note?: string) => void }, to: string, path: string, type: "file" | "junction") {
  try {
    await symlink(to, path, type);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES" && code !== "ENOTSUP") throw error;
    context.skip(`此环境不允许创建 ${type} 链接（${code}）`);
    return false;
  }
}

describe("Agent 项目信息草稿", () => {
  it("无有效意图时不调用模型、不起草；无有用内容不生成占位", async () => {
    await expect(coordinator()({ model, effectiveInput: "  " })).resolves.toMatchObject({ status: "skipped" });
    await expect(coordinator()({ model, effectiveInput: "token: ghp_abcdefghijklmnopqrstuvwxyz" })).resolves.toMatchObject({ status: "skipped" });
    expect(chatCompletion).not.toHaveBeenCalled();
    modelOutput({ pending: ["尚未决定"] });
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(await readdir(workspaceRoot)).toEqual([]);
  });

  it("空工作区不引用用户输入、不产出种子文档；同回合只运行一次", async () => {
    modelOutput({ seed: { 目标: goal }, facts: [{ entry: "README.md" }], children: [{ directory: "fake" }] }, [], (messages) => {
      // 用户输入不注入上下文：任何消息都不含目标原文。
      expect(JSON.stringify(messages)).not.toContain(goal);
    });
    const ask = vi.fn(approve);
    const run = coordinator(ask);
    const result = run(draftRequest);
    expect(run(draftRequest)).toBe(result);
    await expect(result).resolves.toMatchObject({ status: "skipped", created: [] });
    expect(chatCompletion).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[0]?.[1].map(({ role }) => role)).toEqual(["system", "user"]);
    expect(ask).not.toHaveBeenCalled();
    await expectMissing();
  });

  it("已有项目按需读取代表文件并脱敏；decisions/proposals/conflicts 被忽略，不注入用户输入", async () => {
    const agents = "长期禁止联网\nAPI key: sk-abcdefghijklmnopqrstuvwxyz\n";
    const claude = "需要联网\n补充离线缓存方案\n";
    await writeFile(join(workspaceRoot, "AGENTS.md"), agents);
    await writeFile(join(workspaceRoot, "CLAUDE.md"), claude);
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }], decisions: ["源码放在 src"], proposals: ["离线缓存方案"],
      conflicts: ["AGENTS.md 禁止联网，与 CLAUDE.md 要求联网冲突"] },
    [[read("AGENTS.md", "agents"), read("CLAUDE.md", "claude")]], (messages) => {
      const transcript = JSON.stringify(messages);
      expect(transcript).toContain("长期禁止联网");
      expect(transcript).toContain("敏感内容已省略");
      expect(transcript).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
      expect(transcript).not.toContain(goal);
    });
    await expect(coordinator(approve)(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(JSON.stringify(complete.mock.calls[1]?.[1])).not.toContain("长期禁止联网");
    expect(complete).toHaveBeenCalledTimes(3);
    const saved = await readFile(target(), "utf8");
    // 无根 package.json 时目录树仍列出根一层：路径证据以树行出现在第 3 章，不再输出重复的仓库定位条目。
    expect(saved).toContain("## 3. 完整目录 & 包说明\n- 目录树");
    expect(saved).toContain("- └── config.ts");
    expect(saved).not.toContain("仓库定位：");
    // decisions/proposals/conflicts 不再落盘；用户输入原文不出现。
    expect(saved).not.toContain("源码放在 src");
    expect(saved).not.toContain("拟议：");
    expect(saved).not.toContain("冲突待确认：");
    expect(saved).not.toContain(goal);
    const validated = validateProjectInformation(saved, "workspace");
    expect(validated).toMatchObject({ status: "available", omitted: false });
    expect(saved).not.toContain("待核实");
    expect(await readFile(join(workspaceRoot, "AGENTS.md"), "utf8")).toBe(agents);
    expect(await readFile(join(workspaceRoot, "CLAUDE.md"), "utf8")).toBe(claude);
  });

  it.each([
    ["未核实的仓库事实", { facts: [{ entry: "pnpm test" }] }],
    ["仅大小写不同的事实", { facts: [{ entry: "Config.ts" }] }],
  ])("不提交%s", async (_title, output) => {
    const ask = vi.fn(approve);
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput(output);
    await expect(coordinator(ask)(draftRequest)).resolves.toMatchObject({ status: "failed", created: [] });
    expect(ask).not.toHaveBeenCalled();
    await expectMissing();
  });

  it("模型输出的占位条目（拟议/待核实/冲突待确认）落盘前整条丢弃", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }], proposals: ["待核实项目中 Processor 文件数量"],
      conflicts: ["冲突待确认：某约定"], decisions: ["拟议：稍后补充"] });
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const saved = await readFile(target(), "utf8");
    expect(saved).not.toContain("待核实");
    expect(saved).not.toContain("拟议：");
    expect(saved).not.toContain("冲突待确认：");
    expect(validateProjectInformation(saved, "workspace")).toMatchObject({ status: "available", omitted: false });
  });

  it("已有损坏资料不触发生成或覆盖", async () => {
    await mkdir(join(workspaceRoot, ".owncoder"));
    await writeFile(target(), "无法识别的版本");
    const ask = vi.fn(approve);
    await expect(coordinator(ask)(draftRequest)).resolves.toMatchObject({ status: "failed", created: [] });
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(await readFile(target(), "utf8")).toBe("无法识别的版本");
  });

  it("发布已发生时，即使同时收到中止，也如实报告落盘", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }] });
    const controller = new AbortController();
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementationOnce(async (source, destination) => {
      await fs.link(source, destination);
      controller.abort();
    });
    await expect(coordinator(approve, controller.signal)(draftRequest))
      .resolves.toEqual({ status: "saved", created: [PROJECT_INFORMATION_FILE] });
    expect(await readFile(target(), "utf8")).toContain("config.ts");
  });

  it("发布失败后不留目标或临时文件", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }] });
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("发布失败"), { code: "EACCES" }));
    await expect(coordinator(approve)(draftRequest)).resolves.toMatchObject({ status: "failed", created: [] });
    await expectMissing();
    expect(await readdir(join(workspaceRoot, ".owncoder"))).toEqual([]);
  });

  it("列根、逐级列相关目录、读取代表文件后先发布子文件再发布总索引", async () => {
    await addChild();
    await writeFile(join(workspaceRoot, "apps/ui/CLAUDE.md"), "界面约定");
    await mkdir(join(workspaceRoot, "apps/other"));
    await writeFile(join(workspaceRoot, "apps/other/AGENTS.md"), "无关项目正文");
    modelOutput({ children: [childDraft] }, [[list("apps", "apps"), list("apps/ui", "ui")], [read("apps/ui/CLAUDE.md", "rule")]],
      (messages) => {
        const transcript = JSON.stringify(messages);
        expect(transcript).toContain("界面约定");
        expect(transcript).not.toContain("无关项目正文");
        expect(transcript).not.toContain("../escape");
      });
    const ask = vi.fn(approve);
    const child = `apps/ui/${PROJECT_INFORMATION_FILE}`;
    await expect(coordinator(ask)(draftRequest))
      .resolves.toEqual({ status: "saved", created: [child, PROJECT_INFORMATION_FILE] });
    expect(complete).toHaveBeenCalledTimes(4);
    expect(vi.mocked(link).mock.calls.map(([, destination]) => destination)).toEqual([join(workspaceRoot, child), target()]);
    expect(ask).not.toHaveBeenCalled();
  });

  it("发布期间替换子项目目录时不向新作用域发布", async () => {
    await addChild();
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementationOnce(async (source, destination) => {
      await rename(join(workspaceRoot, "apps/ui"), join(workspaceRoot, "apps/original"));
      await mkdir(join(workspaceRoot, "apps/ui"));
      await fs.link(source, destination);
    });
    await expect(coordinator(approve)(draftRequest))
      .resolves.toMatchObject({ status: "failed", created: [] });
    await expectMissing();
    expect(await readdir(join(workspaceRoot, "apps/ui"))).toEqual([]);
  });

  it("总索引发布失败时如实报告已创建的子文件", async () => {
    await addChild();
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementationOnce(fs.link).mockRejectedValueOnce(new Error("总索引发布失败"));
    const child = `apps/ui/${PROJECT_INFORMATION_FILE}`;
    await expect(coordinator(approve)(draftRequest))
      .resolves.toMatchObject({ status: "failed", created: [child] });
    expect(await readFile(join(workspaceRoot, child), "utf8")).toContain("仓库定位：form.ts");
    await expectMissing();
  });

  it("子文件发布失败不得创建有效总索引", async () => {
    await addChild();
    vi.mocked(link).mockRejectedValueOnce(new Error("子文件发布失败"));
    await expect(coordinator(approve)(draftRequest))
      .resolves.toMatchObject({ status: "failed", created: [] });
    await expectMissing();
    expect(link).toHaveBeenCalledOnce();
  });

  it("探测到根 package.json 时输出速览、技术栈与六章，顺序正确且不重复", async () => {
    await mkdir(join(workspaceRoot, "packages/core"), { recursive: true });
    await writeFile(join(workspaceRoot, "package.json"), JSON.stringify({ name: "probe-app", packageManager: "pnpm@9.15.9",
      engines: { node: ">=20" }, devDependencies: { vitest: "^5.0.0" } }));
    await writeFile(join(workspaceRoot, "packages/core/package.json"), JSON.stringify({ devDependencies: { typescript: "^5.8.2" } }));
    await writeFile(join(workspaceRoot, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true, moduleResolution: "bundler" } }));
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }], decisions: ["源码放在 src"] });
    await expect(coordinator(approve)(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const saved = await readFile(target(), "utf8");
    const validated = validateProjectInformation(saved, "workspace");
    expect(validated).toMatchObject({ status: "available", omitted: false });
    for (const heading of ["项目名称：probe-app", "项目类型：pnpm monorepo，TypeScript", "核心技术栈：", "架构风格：单包结构", "核心受众：",
      "## 1. 项目概述", "## 2. 技术栈", "## 3. 完整目录 & 包说明", "## 4. 代码风格 & 命名规范", "## 5. 配置 & 环境约定"]) {
      expect(saved.split(heading)).toHaveLength(2);
    }
    expect(saved.indexOf("项目名称：")).toBeLessThan(saved.indexOf("## 1. 项目概述"));
    expect(saved.indexOf("## 1. 项目概述")).toBeLessThan(saved.indexOf("## 2. 技术栈"));
    expect(saved.indexOf("## 2. 技术栈")).toBeLessThan(saved.indexOf("## 3. 完整目录 & 包说明"));
    expect(saved.indexOf("## 3. 完整目录 & 包说明")).toBeLessThan(saved.indexOf("## 4. 代码风格 & 命名规范"));
    expect(saved.indexOf("## 4. 代码风格 & 命名规范")).toBeLessThan(saved.indexOf("## 5. 配置 & 环境约定"));
    expect(saved).toContain("语言：TypeScript ^5.8.2");
    expect(saved).toContain("测试：Vitest ^5.0.0");
    expect(saved).toContain("TypeScript 严格模式：已开启（strict）");
    expect(saved).not.toContain("待核实");
    // 第 3 章：带注释目录树在前，其后是包职责；树可用时不输出重复的仓库定位条目；无内部依赖时不写依赖方向。
    expect(saved).toContain("## 3. 完整目录 & 包说明\n- 目录树");
    expect(saved).toContain("- .  # probe-app");
    expect(saved).not.toContain("仓库定位：");
    expect(saved).toContain("- ├── packages/\n- │   └── core/\n- │       └── package.json");
    expect(saved).toContain("- 包职责：packages/core；无工作区内部依赖");
    expect(saved).not.toContain("依赖方向：");
    // 单包用例未返回 children：不输出子项目索引与子项目细节提示行。
    expect(saved).not.toContain("## 子项目索引");
    expect(saved).not.toContain("子项目细节：");
  });

  it("多包工作区第 3 章输出带注释目录树、包职责与依赖方向，且不超注入预算", async () => {
    await writeFile(join(workspaceRoot, "package.json"), JSON.stringify({ name: "demo-root", description: "演示工作区", packageManager: "pnpm@9.15.9" }));
    for (const [directory, manifest] of [
      ["apps/desktop", { name: "@demo/desktop", description: "桌面端", dependencies: { "@demo/core": "workspace:*" } }],
      ["packages/core", { name: "@demo/core", description: "核心逻辑", devDependencies: { typescript: "^5.8.2" } }],
    ] as const) {
      await mkdir(join(workspaceRoot, directory, "src"), { recursive: true });
      await writeFile(join(workspaceRoot, directory, "package.json"), JSON.stringify(manifest));
      await writeFile(join(workspaceRoot, directory, "src/index.ts"), "export {};\n");
    }
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }] });
    await expect(coordinator(approve)(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const saved = await readFile(target(), "utf8");
    expect(validateProjectInformation(saved, "workspace")).toMatchObject({ status: "available", omitted: false });
    expect(saved).toContain("## 3. 完整目录 & 包说明\n- 目录树");
    expect(saved).not.toContain("仓库定位：");
    expect(saved).toContain("- .  # 演示工作区");
    expect(saved).toContain("- │   └── desktop/  # 桌面端");
    expect(saved).toContain("- │       ├── src/");
    expect(saved).toContain("- 包职责：apps/desktop（@demo/desktop）：桌面端；依赖：@demo/core");
    expect(saved).toContain("- 依赖方向：apps/desktop → packages/core");
    expect(saved).toContain("- 禁止反向依赖：");
    expect(saved).not.toContain("待核实");
    // 未返回 children 时不输出子项目索引与提示行；渲染快照的 visibleIndex 为空。
    expect(saved).not.toContain("## 子项目索引");
    expect(saved).not.toContain("子项目细节：");
  });

  it("多包工作区返回 children 时索引行为六段（末列为子档路径）且概述章含提示行", async () => {
    await writeFile(join(workspaceRoot, "package.json"), JSON.stringify({ name: "demo-root", description: "演示工作区", packageManager: "pnpm@9.15.9" }));
    for (const [directory, manifest] of [
      ["apps/desktop", { name: "@demo/desktop", description: "桌面端", dependencies: { "@demo/core": "workspace:*" } }],
      ["packages/core", { name: "@demo/core", description: "核心逻辑", devDependencies: { typescript: "^5.8.2" } }],
    ] as const) {
      await mkdir(join(workspaceRoot, directory, "src"), { recursive: true });
      await writeFile(join(workspaceRoot, directory, "package.json"), JSON.stringify(manifest));
      await writeFile(join(workspaceRoot, directory, "src/index.ts"), "export {};\n");
    }
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }], children: [
      { directory: "packages/core", id: "core", name: "核心", responsibility: "核心逻辑", whenToRead: "改核心时",
        facts: [{ entry: "package.json" }], decisions: [], proposals: [], conflicts: [] },
    ] }, [[list("packages", "packages"), list("packages/core", "core")]]);
    const outcome = await coordinator(approve)(draftRequest);
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: "saved" });
    const saved = await readFile(target(), "utf8");
    const validated = validateProjectInformation(saved, "workspace");
    expect(validated).toMatchObject({ status: "available", omitted: false });
    if (validated.status !== "available") throw new Error(validated.reason);
    expect(saved).toContain("## 子项目索引");
    expect(saved).toContain(`- core | 核心 | packages/core | 核心逻辑 | 改核心时 | packages/core/${PROJECT_INFORMATION_FILE}`);
    expect(saved).toContain("子项目细节：需要某子项目细节时，可读取其子项目文档（路径见「子项目索引」末列）");
    expect(validated.visibleIndex).toEqual([
      { id: "core", name: "核心", directory: "packages/core", responsibility: "核心逻辑", whenToRead: "改核心时",
        path: `packages/core/${PROJECT_INFORMATION_FILE}` },
    ]);
    await expect(access(join(workspaceRoot, "packages/core", PROJECT_INFORMATION_FILE))).resolves.toBeUndefined();
    expect(saved).not.toContain("待核实");
  });

  it("模型 directoryNotes 命中目录树时写入注释，非法或不存在路径的注释被丢弃", async () => {
    await writeFile(join(workspaceRoot, "package.json"), JSON.stringify({ name: "notes-app", packageManager: "pnpm@9.15.9" }));
    await mkdir(join(workspaceRoot, "packages/core/src/harness"), { recursive: true });
    await writeFile(join(workspaceRoot, "packages/core/package.json"), JSON.stringify({ name: "@demo/core" }));
    await writeFile(join(workspaceRoot, "packages/core/src/harness/loop.ts"), "export {};\n");
    for (const [directory, file] of [["docs", "guide.md"], ["assets", "logo.svg"]] as const) {
      await mkdir(join(workspaceRoot, directory));
      await writeFile(join(workspaceRoot, directory, file), "x");
    }
    modelOutput({ facts: [{ entry: "package.json" }], directoryNotes: [
      { path: "docs", note: "设计文档" },
      { path: "packages/core/src/harness/", note: "会话执行 harness" },
      { path: "不存在/目录", note: "不该出现" },
      { path: "../escape", note: "越界路径" },
      { path: "assets", note: "token: ghp_abcdefghijklmnopqrstuvwxyz" },
      { path: "packages/core", note: "模型编造的职责" },
      { note: "缺少路径" },
    ] });
    await expect(coordinator(approve)(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const saved = await readFile(target(), "utf8");
    expect(validateProjectInformation(saved, "workspace")).toMatchObject({ status: "available", omitted: false });
    expect(saved).toContain("├── docs/  # 设计文档");
    expect(saved).toContain("└── harness/  # 会话执行 harness");
    // 确定性注释优先：包目录用 name，模型注释不覆盖。
    expect(saved).toContain("└── core/  # @demo/core");
    for (const bad of ["不该出现", "越界路径", "ghp_", "模型编造的职责", "待核实"]) expect(saved).not.toContain(bad);
  });

  it("directoryNotes 非数组时忽略，不影响落盘", async () => {
    await writeFile(join(workspaceRoot, "package.json"), JSON.stringify({ name: "plain-app" }));
    await mkdir(join(workspaceRoot, "docs"));
    await writeFile(join(workspaceRoot, "docs/guide.md"), "x");
    modelOutput({ facts: [{ entry: "package.json" }], directoryNotes: "不是数组" });
    await expect(coordinator(approve)(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const saved = await readFile(target(), "utf8");
    expect(saved).toContain("├── docs/\n");
    expect(validateProjectInformation(saved, "workspace")).toMatchObject({ status: "available", omitted: false });
  });

  it("Maven 多模块：第 3 章含各模块包职责，子项目索引与子档由 pom 探测生成，不注入用户输入", async () => {
    await writeFile(join(workspaceRoot, "pom.xml"), `<project><artifactId>marking-papers</artifactId><name>MarkingPapers</name>
      <modules><module>api</module><module>module</module><module>system</module></modules></project>`);
    await mkdir(join(workspaceRoot, "api/src/main/java"), { recursive: true });
    await writeFile(join(workspaceRoot, "api/pom.xml"), "<project><artifactId>paper-api</artifactId><description>接口定义</description></project>");
    await mkdir(join(workspaceRoot, "module/src/main/java"), { recursive: true });
    await writeFile(join(workspaceRoot, "module/pom.xml"), `<project><artifactId>paper-module</artifactId>
      <dependencies><dependency><artifactId>paper-api</artifactId></dependency></dependencies></project>`);
    await mkdir(join(workspaceRoot, "system"), { recursive: true });
    await writeFile(join(workspaceRoot, "system/pom.xml"), "<project><artifactId>paper-system</artifactId></project>");
    // 模型只列根目录、不给 children：Maven 子档仍由 pom 探测确定性生成。
    modelOutput({}, [], (messages) => {
      expect(JSON.stringify(messages)).not.toContain(goal);
    });
    const outcome = await coordinator()(draftRequest);
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: "saved" });
    const saved = await readFile(target(), "utf8");
    expect(validateProjectInformation(saved, "workspace")).toMatchObject({ status: "available", omitted: false });
    expect(saved).toContain("包职责：api：Maven 模块（paper-api），接口定义，含 Java 源码");
    expect(saved).toContain("依赖方向：module → api");
    expect(saved).toContain("## 子项目索引");
    expect(saved).toContain(`paper-api | paper-api | api | Maven 模块（paper-api），含 Java 源码 | 修改该模块时 | api/${PROJECT_INFORMATION_FILE}`);
    expect(saved).not.toContain(goal);
    expect(saved).not.toContain("待核实");
    // 三个模块的子档均落盘，内容来自 pom 探测。
    for (const directory of ["api", "module", "system"]) {
      const child = await readFile(join(workspaceRoot, directory, PROJECT_INFORMATION_FILE), "utf8");
      expect(validateProjectInformation(child, "child")).toMatchObject({ status: "available", omitted: false });
      expect(child).toContain("Maven 模块");
      expect(child).not.toContain("待核实");
    }
    const apiChild = await readFile(join(workspaceRoot, "api", PROJECT_INFORMATION_FILE), "utf8");
    expect(apiChild).toContain("接口定义");
    expect(apiChild).toContain("仓库定位：src/main/java/");
    const moduleChild = await readFile(join(workspaceRoot, "module", PROJECT_INFORMATION_FILE), "utf8");
    expect(moduleChild).toContain("依赖兄弟模块：paper-api");
  });

  it("Maven 多模块模型返回 {} 时仍按 pom 探测落盘子档与索引（兜底）", async () => {
    await writeFile(join(workspaceRoot, "pom.xml"), "<project><modules><module>api</module></modules></project>");
    await mkdir(join(workspaceRoot, "api"), { recursive: true });
    await writeFile(join(workspaceRoot, "api/pom.xml"), "<project><artifactId>paper-api</artifactId></project>");
    modelOutput({});
    const outcome = await coordinator()(draftRequest);
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: "saved" });
    const saved = await readFile(target(), "utf8");
    expect(saved).toContain("## 子项目索引");
    expect(saved).toContain("包职责：api：Maven 模块（paper-api）");
    await expect(access(join(workspaceRoot, "api", PROJECT_INFORMATION_FILE))).resolves.toBeUndefined();
    expect(saved).not.toContain("待核实");
  });
});


describe("草拟工具协议、停止与发布", () => {
  const seed = () => respond("{}");

  it("首轮提前给稿只提示重试一次；再次提前给稿不发布", async () => {
    steps(seed(), seed());
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[1]?.[1].at(-1)?.content).toContain("还没有成功列出根目录");
    await expectMissing();
  });

  it("提前给稿后的重试未能列根，立即跳过，不再调用模型", async () => {
    steps(seed(), respond(null, [list("not-listed", "not-root")]));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(opendir).not.toHaveBeenCalled();
    await expectMissing();
  });

  it("一次提醒后可以成功列根；工具伴随文本不采用也不回送", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    steps(seed(), respond("不是最终稿", [list()]), respond(JSON.stringify({ facts: [{ entry: "config.ts" }] })));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(toolResults(3, [list()])[0]?.is_error).toBe(false);
    expect(JSON.stringify(complete.mock.calls[2]?.[1])).not.toContain("不是最终稿");
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it.each([
    { name: "显式跳过", tail: [respond("{}")], status: "skipped", calls: 3 },
    { name: "空文本", tail: [respond("")], status: "skipped", calls: 3 },
    { name: "非法格式", tail: [respond("无效 JSON")], status: "failed", calls: 3 },
    { name: "仍请求工具", tail: [respond(null, [list(".", "late")]), respond("{}")], status: "skipped", calls: 4 },
  ])("工具轮内才评估最终稿：$name", async ({ tail, status, calls }) => {
    const batch = Array.from({ length: 5 }, (_, i) => list(".", `too-many-${i}`));
    steps(respond(null, [list()]), respond(null, batch), ...tail);
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status });
    expect(complete).toHaveBeenCalledTimes(calls);
    expect(complete.mock.calls.every(([, , opts]) => !!opts?.tools)).toBe(true);
    expect(opendir).toHaveBeenCalledOnce();
    await expectMissing();
  });

  it("模型未给出条目但根目录可探测时，仅用目录与 package.json 探测结果落盘最小项目信息", async () => {
    await writeFile(join(workspaceRoot, "README.md"), "# demo\n");
    modelOutput({});
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved", created: [PROJECT_INFORMATION_FILE] });
    const saved = await readFile(target(), "utf8");
    expect(validateProjectInformation(saved, "workspace")).toMatchObject({ status: "available", omitted: false });
    expect(saved).toContain("- └── README.md");
    expect(saved).toContain("## 1. 项目概述\n- ");
    expect(saved).not.toContain("待核实");
    expect(saved).not.toContain("拟议：");
    expect(saved).not.toContain("冲突待确认：");
  });

  it("模型未给出条目且探测到根 package.json 时，兜底文档含速览、技术栈、目录树与包职责", async () => {
    await writeFile(join(workspaceRoot, "package.json"), JSON.stringify({ name: "probed-app", description: "探测应用", packageManager: "pnpm@9.15.9",
      engines: { node: ">=20" }, devDependencies: { typescript: "^5.8.2", vitest: "^5.0.0" } }));
    await writeFile(join(workspaceRoot, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { strict: true, moduleResolution: "bundler" } }));
    await mkdir(join(workspaceRoot, "packages/core"), { recursive: true });
    await writeFile(join(workspaceRoot, "packages/core/package.json"), JSON.stringify({ name: "@probed/core" }));
    modelOutput({ decisions: ["转述的决定"] });
    const outcome = await coordinator()(draftRequest);
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: "saved", note: expect.stringContaining("探测结果") });
    const saved = await readFile(target(), "utf8");
    expect(validateProjectInformation(saved, "workspace")).toMatchObject({ status: "available", omitted: false });
    for (const expected of ["项目名称：probed-app", "核心技术栈：", "## 1. 项目概述\n- probed-app：探测应用，pnpm workspace monorepo",      "## 2. 技术栈\n- 语言：TypeScript ^5.8.2", "## 3. 完整目录 & 包说明\n- 目录树", "- 包职责：packages/core（@probed/core）；无工作区内部依赖",
      "## 4. 代码风格 & 命名规范\n- TypeScript 严格模式：已开启（strict）", "- 包管理：pnpm@9.15.9，锁文件 pnpm-lock.yaml"]) {
      expect(saved.split(expected), expected).toHaveLength(2);
    }
    expect(saved).not.toContain("转述的决定");
    expect(saved).not.toContain("待核实");
    expect(saved).not.toContain("## 子项目索引");
    expect(saved).not.toContain("子项目细节：");
  });

  it("空工作区模型也未给出条目时保持跳过并带原因", async () => {
    modelOutput({});
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped", reason: "模型未找到可核实的长期信息" });
    await expectMissing();
  });

  it("事实条目带树线、行首 -、仓库定位前缀或尾部注释时视为与证据一致，落盘用证据原样标签", async () => {
    await mkdir(join(workspaceRoot, "apps"), { recursive: true });
    await writeFile(join(workspaceRoot, "apps/form.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "├── apps/" }, { entry: "- apps" }, { entry: "仓库定位：apps" }, { entry: "apps/  # 入口" }],
      children: [{ ...childDraft, directory: "apps", facts: [{ entry: "├── form.ts" }, { entry: "仓库定位：form.ts" }, { entry: "form.ts  # 入口" }] }] },
    [[list("apps", "apps")]]);
    const child = `apps/${PROJECT_INFORMATION_FILE}`;
    await expect(coordinator()(draftRequest)).resolves.toEqual({ status: "saved", created: [child, PROJECT_INFORMATION_FILE] });
    const saved = await readFile(target(), "utf8");
    expect(validateProjectInformation(saved, "workspace")).toMatchObject({ status: "available", omitted: false });
    expect(saved).toContain("- └── apps/");
    // 总档第 3 章由探测目录树承担；子档的事实条目只保留证据原样标签，不带树线与注释。
    const childDoc = await readFile(join(workspaceRoot, child), "utf8");
    expect(childDoc.split("仓库定位：form.ts")).toHaveLength(2);
    expect(childDoc).not.toContain("# 入口");
    expect(childDoc).not.toContain("├──");
  });

  it.each([
    ["拼接出未列出的路径", { facts: [{ entry: "apps/src" }] }],
    ["仅大小写不同的事实", { facts: [{ entry: "Config.ts" }] }],
  ])("%s的事实条目仍整份失败", async (_title, output) => {
    await mkdir(join(workspaceRoot, "apps/src"), { recursive: true });
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput(output);
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "failed", created: [] });
    await expectMissing();
  });

  it.each(["apps/", "./apps"])("children.directory 写成 %s 时按格式归一命中已列出的子项目", async (directory) => {
    await mkdir(join(workspaceRoot, "apps"), { recursive: true });
    await writeFile(join(workspaceRoot, "apps/form.ts"), "export {};\n");
    const child = `apps/${PROJECT_INFORMATION_FILE}`;
    modelOutput({ children: [{ ...childDraft, directory }] }, [[list("apps", "apps")]]);
    await expect(coordinator()(draftRequest)).resolves.toEqual({ status: "saved", created: [child, PROJECT_INFORMATION_FILE] });
    expect(await readFile(target(), "utf8")).toContain(`ui | 界面 | apps | 处理账目表单 | 修改界面时 | ${child}`);
    expect(await readFile(join(workspaceRoot, child), "utf8")).toContain("form.ts");
  });

  it("children.directory 归一后仍须命中已成功列出的目录，大小写不同或未列出时照旧省略", async () => {
    await mkdir(join(workspaceRoot, "apps"), { recursive: true });
    await writeFile(join(workspaceRoot, "apps/form.ts"), "export {};\n");
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }], children: [{ ...childDraft, directory: "Apps/" }, { ...childDraft, directory: "packages" }] },
      [[list("apps", "apps")]]);
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved", created: [PROJECT_INFORMATION_FILE] });
    const saved = await readFile(target(), "utf8");
    expect(saved).not.toContain("## 子项目索引");
    await expect(readFile(join(workspaceRoot, "apps", PROJECT_INFORMATION_FILE), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("最终提示在工具结果之后附带可逐字复制的根目录证据清单", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    await mkdir(join(workspaceRoot, "src"), { recursive: true });
    await writeFile(join(workspaceRoot, "src/form.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }] }, [], (messages) => {
      expect(messages.map(({ role }) => role)).toEqual(["system", "user", "assistant", "tool", "user", "user"]);
      expect(messages.slice(-2)).toEqual([{ role: "user", content: "根据根目录检查，使用已有项目格式。" },
        { role: "user", content: "可核实条目清单（逐行原样复制）：\nconfig.ts\nsrc/" }]);
    });
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
  });

  it("事实条目仅首尾引号、./ 前缀或目录尾斜杠不同时视为与证据一致，落盘用证据原样标签", async () => {
    await mkdir(join(workspaceRoot, "apps"), { recursive: true });
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: '"./apps"' }, { entry: "./config.ts" }] });
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(validateProjectInformation(await readFile(target(), "utf8"), "workspace")).toMatchObject({ status: "available", omitted: false });
  });

  it("模型点名未核实的子项目时只省略该条，不使整份总档失败", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }], decisions: ["源码放在 src"], children: [{ directory: "fake", id: "fake",
      name: "未知", responsibility: "无", whenToRead: "无" }] });
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved", created: [PROJECT_INFORMATION_FILE] });
    const saved = await readFile(target(), "utf8");
    expect(saved).not.toContain("## 子项目索引");
    expect(validateProjectInformation(saved, "workspace")).toMatchObject({ status: "available", omitted: false });
  });

  it.each(["", "非法 ID", "x".repeat(129), "a"])("无效或重复调用 ID %s 使整批不执行", async (id) => {
    const batch = [list(".", "a"), list(".", id)];
    steps(respond(null, batch), seed());
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[1]?.[2]?.tools).toBeUndefined();
    expect(opendir).not.toHaveBeenCalled();
    await expectMissing();
  });

  it("为每轮重用的协议占位 ID 产生唯一历史配对", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    const root = list(".", "call_0");
    const repeat = list(".", "call_0");
    steps(respond(null, [root]), respond(null, [repeat]), respond(JSON.stringify({ facts: [{ entry: "config.ts" }] })));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const history = complete.mock.calls[2]![1];
    const ids = history.filter(({ role }) => role === "tool").map(({ tool_call_id }) => tool_call_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    const assistantIDs = history.flatMap(({ tool_calls }) => tool_calls?.map(({ id }) => id) ?? []);
    expect(assistantIDs).toEqual(ids);
  });

  it("单批超过四个合法工具调用时全部执行，不截取也不拒绝", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    const batch = [list(), ...Array.from({ length: 5 }, (_, i) => call(`unknown-${i}`, "unknown_tool", {}))];
    steps(respond(null, batch), respond(JSON.stringify({ facts: [{ entry: "config.ts" }] })));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(complete).toHaveBeenCalledTimes(2);
    const tools = complete.mock.calls[1]?.[1].filter(({ role }) => role === "tool");
    expect(tools).toHaveLength(6);
    expect(tools?.filter(({ is_error }) => is_error)).toHaveLength(5);
  });

  it("累计工具尝试超过十五次仍继续，第三十二次模型调用保留给无工具收尾", async () => {
    const batches = Array.from({ length: draftLimits.modelCalls - 1 }, (_, i) => respond(null, [call(`attempt-${i}`, "unknown_tool", {})]));
    steps(...batches, respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(complete).toHaveBeenCalledTimes(draftLimits.modelCalls);
    expect(complete.mock.calls.map(([, , opts]) => !!opts?.tools))
      .toEqual(Array.from({ length: draftLimits.modelCalls }, (_, i) => i < draftLimits.modelCalls - 1));
    const tools = complete.mock.calls.at(-1)?.[1].filter(({ role }) => role === "tool");
    expect(tools).toHaveLength(draftLimits.modelCalls - 1);
    expect(tools?.every(({ is_error }) => is_error)).toBe(true);
  });

  it("无法解析的参数、未知工具与 I/O 失败只回送短错误", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "文件正文");
    vi.mocked(open).mockRejectedValueOnce(new Error(`I/O 错误：${workspaceRoot}`));
    const malformed = list(".", "bad-json");
    malformed.function.arguments = "{bad";
    const oversized = call("large-arg", "list_dir", { path: "x".repeat(limits.argumentBytes) });
    const batch = [malformed, oversized, call("unknown", "unknown_tool", {}), read("config.ts", "io-failure")];
    steps(respond(null, [list()]), respond(null, batch), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const replies = toolResults(3, batch);
    expect(replies.map(({ content, is_error }) => [is_error, content])).toEqual([
      [true, expect.stringContaining("参数无效")], [true, expect.stringContaining("参数无效")],
      [true, expect.stringContaining("不支持")], [true, "无法读取目录或文件"],
    ]);
    expect(JSON.stringify(complete.mock.calls[2]?.[1])).not.toContain(workspaceRoot.replaceAll("\\", "\\\\"));
    expect(JSON.stringify(complete.mock.calls[2]?.[1])).not.toContain("{bad");
  });

  it("模型返回前中止时不执行后续工具或发布", async () => {
    const parent = new AbortController();
    steps(respond(null, [list()]), async () => {
      expect(complete.mock.calls[1]?.[2]?.signal).toBe(complete.mock.calls[0]?.[2]?.signal);
      parent.abort();
      expect(complete.mock.calls[1]?.[2]?.signal?.aborted).toBe(true);
      return seed();
    });
    await expect(coordinator(undefined, parent.signal)(draftRequest)).resolves.toMatchObject({ status: "aborted", created: [] });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(link).not.toHaveBeenCalled();
    await expectMissing();
  });

  it("读取文件途中取消，不向模型回送正文，也不执行同批剩余调用", async () => {
    const parent = new AbortController();
    for (const file of ["a.txt", "b.txt"]) await writeFile(join(workspaceRoot, file), "不应回送正文");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await fs.open(...args);
      parent.abort();
      return handle;
    });
    steps(respond(null, [list()]), respond(null, [read("a.txt", "first"), read("b.txt", "second")]));
    await expect(coordinator(undefined, parent.signal)(draftRequest)).resolves.toMatchObject({ status: "aborted", created: [] });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledOnce();
    expect(link).not.toHaveBeenCalled();
    await expectMissing();
  });

  it("总时限适用于无工具收尾，超时不会发布", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    try {
      steps(respond(null, [list()]), respond(null, [call("bad-name", "bad name", {})]), async () => {
        deadline.abort(new DOMException("超时", "TimeoutError"));
        return seed();
      });
      await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "failed", reason: "项目信息草拟超时", created: [] });
      expect(timeout).toHaveBeenCalledWith(draftLimits.timeoutMs);
      expect(complete.mock.calls[2]?.[2]?.tools).toBeUndefined();
      expect(link).not.toHaveBeenCalled();
      await expectMissing();
    } finally {
      timeout.mockRestore();
    }
  });

  it("已存在有效文件不调用模型；起草期间新建的文件不被覆盖", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    const other = "# 项目架构文档 v2\n更新日期: 2025-01-01\n## 1. 项目概述\n- 并发创建的工作区约定\n";
    steps(respond(null, [list()]), async () => {
      await mkdir(join(workspaceRoot, ".owncoder"));
      await writeFile(target(), other);
      return respond(JSON.stringify({ facts: [{ entry: "config.ts" }] }));
    });
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "failed", created: [] });
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped", created: [] });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(link).not.toHaveBeenCalled();
    await expect(readFile(target(), "utf8")).resolves.toBe(other);
  });
});


describe("有界只读工作区证据", () => {
  it("必须先列根，再按实际回送授权；相关路径线索不授予访问", async () => {
    await mkdir(join(workspaceRoot, "apps/ui"), { recursive: true });
    await writeFile(join(workspaceRoot, "apps/ui/form.ts"), "表单正文");
    const early = [list("apps", "before-root"), list(), read("apps/ui/form.ts", "not-listed")];
    const nested = [list("apps", "apps"), list("apps/ui", "ui"), read("apps/ui/form.ts", "form")];
    steps(respond(null, early), respond(null, nested), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(toolResults(2, early).map(({ is_error }) => is_error)).toEqual([true, false, true]);
    expect(toolResults(3, nested).map(({ is_error }) => is_error)).toEqual([false, false, false]);
    expect(toolResults(3, nested)[2]?.content).toContain("表单正文");
  });

  it("拒绝绝对路径、父路径、盘符相对路径、UNC 以及 ADS", async () => {
    const paths = [join(workspaceRoot, "a.txt"), "../a.txt", "C:a.txt", "\\\\server\\share\\a.txt", "a.txt:stream"];
    await writeFile(join(workspaceRoot, "a.txt"), "不应回送正文");
    const batch = paths.map((path, i) => read(path, `bad-path-${i}`));
    steps(respond(null, [list()]), respond(null, batch.slice(0, 4)), respond(null, batch.slice(4)), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const replies = [...toolResults(3, batch.slice(0, 4)), ...toolResults(4, batch.slice(4))];
    expect(replies.map(({ is_error, content }) => [is_error, content])).toEqual(paths.map(() => [true, "需要安全有效的工作区相对路径"]));
    expect(readOpens()).toEqual([]);
  });

  it("被替换成 junction 的中间目录不能用于读取已授权的文件", async (context) => {
    const parent = join(workspaceRoot, "parent");
    const replacement = join(workspaceRoot, "replacement");
    await mkdir(parent);
    await mkdir(replacement);
    await writeFile(join(parent, "allowed.txt"), "原内容");
    await writeFile(join(replacement, "allowed.txt"), "禁止回送的新内容");
    const probe = join(workspaceRoot, "probe-link");
    if (!await linkOrSkip(context, replacement, probe, "junction")) return;
    await rm(probe);
    const file = read("parent/allowed.txt", "linked-ancestor");
    steps(respond(null, [list()]), respond(null, [list("parent", "parent")]), async () => {
      await rename(parent, join(workspaceRoot, "original"));
      await symlink(replacement, parent, "junction");
      return respond(null, [file]);
    }, respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(toolResults(4, [file])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("链接") });
    expect(readOpens()).toEqual([]);
  });

  it("已列出的文件被替换成符号链接后拒绝读取", async (context) => {
    const file = join(workspaceRoot, "a.txt");
    const replacement = join(workspaceRoot, "b.txt");
    const prepared = join(workspaceRoot, "prepared-link");
    await writeFile(file, "原内容");
    await writeFile(replacement, "禁止回送的新内容");
    if (!await linkOrSkip(context, replacement, prepared, "file")) return;
    const call = read("a.txt", "file-link");
    steps(respond(null, [list()]), async () => {
      await rm(file);
      await rename(prepared, file);
      return respond(null, [call]);
    }, respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(toolResults(3, [call])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("链接") });
    expect(readOpens()).toEqual([]);
  });

  it("每目录两份文件且每文件一段；超大、二进制及无效行范围不占用额外读取", async () => {
    await mkdir(join(workspaceRoot, "nested"));
    await writeFile(join(workspaceRoot, "huge.txt"), Buffer.alloc(limits.fileBytes + 1));
    await writeFile(join(workspaceRoot, "binary.txt"), Buffer.from([0xff, 0, 0xfe]));
    await writeFile(join(workspaceRoot, "extra.txt"), "第三份文件");
    await writeFile(join(workspaceRoot, "nested/lines.txt"), "第一行\n第二行\n第三行\n");
    await writeFile(join(workspaceRoot, "nested/bad.txt"), "不合法行范围");
    const denied = [read("huge.txt", "huge"), read("binary.txt", "binary"), read("extra.txt", "third"), list("nested", "nested")];
    const range = [read("nested/lines.txt", "range", 2, 1), read("nested/lines.txt", "again"), read("nested/bad.txt", "fraction", 1.5)];
    steps(respond(null, [list()]), respond(null, denied), respond(null, range), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(toolResults(3, denied).map(({ is_error, content }) => [is_error, content])).toEqual([
      [true, expect.stringContaining("大小上限")], [true, "无法读取目录或文件"],
      [true, expect.stringContaining("代表文件额度")], [false, expect.stringContaining("lines.txt")],
    ]);
    const [text, repeat, invalid] = toolResults(4, range);
    expect(text).toMatchObject({ is_error: false, content: expect.stringContaining("第二行") });
    expect(text?.content).not.toMatch(/第一行|第三行/u);
    expect(repeat).toMatchObject({ is_error: true, content: expect.stringContaining("已尝试") });
    expect(invalid).toMatchObject({ is_error: true, content: expect.stringContaining("整数") });
    expect(readOpens()).toHaveLength(2);
  });

  it("只回送请求范围内最多 120 行，超出工具范围的行数被拒绝", async () => {
    const lines = Array.from({ length: limits.fileLines + 3 }, (_, i) => `行-${i + 1}`);
    for (const file of ["lines.txt", "bad.txt"]) await writeFile(join(workspaceRoot, file), lines.join("\n"));
    const batch = [read("lines.txt", "max-lines", 2, limits.fileLines), read("bad.txt", "over-lines", 1, limits.fileLines + 1)];
    steps(respond(null, [list()]), respond(null, batch), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const [valid, invalid] = toolResults(3, batch);
    expect(valid?.is_error).toBe(false);
    const returned = valid?.content?.split("\n");
    expect(returned).toHaveLength(limits.fileLines);
    expect(returned?.at(0)).toMatch(/行-2$/u);
    expect(returned?.at(-1)).toMatch(/行-121$/u);
    expect(invalid).toMatchObject({ is_error: true, content: expect.stringContaining("整数") });
    expect(readOpens()).toHaveLength(1);
  });

  it("目录扫描最多 256 项、最多回送 64 项；截断未回送的条目不授权", async () => {
    const entries = Array.from({ length: limits.scannedEntries + 10 }, (_, i) => `entry-${i}.txt`);
    await Promise.all(entries.map((name) => writeFile(join(workspaceRoot, name), "不可读取未回送条目")));
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let scanned = 0;
    vi.mocked(opendir).mockImplementationOnce(async (path, opts) => {
      const dir = await fs.opendir(path, opts);
      const next = dir.read.bind(dir);
      dir.read = (() => { scanned++; return next(); }) as typeof dir.read;
      return dir;
    });
    let hidden: ToolCall;
    complete.mockImplementation(async (_model, history) => {
      const tools = history.filter(({ role }) => role === "tool");
      if (!tools.length) return respond(null, [list()]);
      if (tools.length === 1) {
        const shown = (paired(history, [list()])[0]?.content ?? "").split("\n");
        expect(shown.pop()).toBe("[结果已截断]");
        expect(shown).toHaveLength(limits.returnedEntries);
        hidden = read(entries.find((entry) => !shown.includes(entry))!, "hidden-entry");
        return respond(null, [hidden]);
      }
      expect(paired(history, [hidden])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("已返回的文件") });
      return respond("{}");
    });
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(scanned).toBe(limits.scannedEntries);
    expect(readOpens()).toEqual([]);
  });

  it("字节截断的目录输出也不会授权未完整回送的名称", async () => {
    const entries = Array.from({ length: 32 }, (_, i) => `${"项".repeat(60)}-${i}.txt`);
    await Promise.all(entries.map((name) => writeFile(join(workspaceRoot, name), "不应回送")));
    let hidden: ToolCall;
    complete.mockImplementation(async (_model, history) => {
      const tools = history.filter(({ role }) => role === "tool");
      if (!tools.length) return respond(null, [list()]);
      if (tools.length === 1) {
        const output = paired(history, [list()])[0]?.content ?? "";
        const shown = output.split("\n");
        expect(shown.pop()).toBe("[结果已截断]");
        expect(shown.every((name) => entries.includes(name))).toBe(true);
        expect(Buffer.byteLength(output)).toBeLessThanOrEqual(limits.resultBytes);
        hidden = read(entries.find((entry) => !shown.includes(entry))!, "hidden-by-bytes");
        return respond(null, [hidden]);
      }
      expect(paired(history, [hidden])[0]?.is_error).toBe(true);
      return respond("{}");
    });
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(readOpens()).toEqual([]);
  });

  it("目录预算最多允许四个子目录，不会打开第五个已发现的子目录", async () => {
    const dirs = ["d0", "d1", "d2", "d3", "d4"];
    for (const dir of dirs) await mkdir(join(workspaceRoot, dir));
    const four = dirs.slice(0, 4).map((dir) => list(dir, dir));
    const extra = list(dirs[4], "dir-limit");
    steps(respond(null, [list()]), respond(null, four), respond(null, [extra]), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(toolResults(3, four).every(({ is_error }) => is_error === false)).toBe(true);
    expect(toolResults(4, [extra])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("目录探索额度") });
    expect(opendir).toHaveBeenCalledTimes(1 + limits.subdirectories);
  });

  it.each([false, true])("累计读取与回送预算独立限制（长内容：%s）", async (long) => {
    const dirs = ["d0", "d1", "d2", "d3", "d4"];
    for (const folder of dirs) await mkdir(join(workspaceRoot, folder));
    const front = long ? `token: ghp_abcdefghijklmnopqrstuvwxyz\n${"甲".repeat(3000)}\n` : "首行\n";
    const chunk = front + "a".repeat(limits.fileBytes - Buffer.byteLength(front));
    const paths = ["", ...dirs.slice(0, 4)].flatMap((folder) => ["a.txt", "b.txt"].map((file) => folder ? `${folder}/${file}` : file));
    await Promise.all(paths.map((path) => writeFile(join(workspaceRoot, path), chunk)));
    const dirsBatch = dirs.slice(0, 4).map((dir) => list(dir, dir));
    const reads = paths.map((path, i) => read(path, `file-${i}`, 1, long ? 2 : 1));

    const batches = long ? [[list()], dirsBatch, reads.slice(0, 4), reads.slice(4, 8)]
      : [[list()], dirsBatch, reads, [call("bad-name", "bad name", {})]];
    steps(...batches.map((batch) => respond(null, batch)), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const finalCall = complete.mock.calls.at(-1)!;
    expect(finalCall[2]?.tools).toBeUndefined();
    const outputs = finalCall[1].filter(({ role }) => role === "tool");
    const bytes = outputs.map(({ content }) => Buffer.byteLength(content ?? ""));
    expect(Math.max(...bytes)).toBeLessThanOrEqual(limits.resultBytes);
    expect(bytes.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(limits.totalResultBytes);

    if (long) {
      expect(bytes.reduce((sum, n) => sum + n, 0)).toBeGreaterThan(limits.totalResultBytes - limits.resultBytes);
      for (const reply of outputs.filter(({ name }) => name === "read_file")) {
        expect(reply.content).toContain("[结果已截断]");
        expect(reply.content).toContain("敏感内容已省略");
        expect(reply.content).not.toMatch(/\ufffd|ghp_abcdefghijklmnopqrstuvwxyz/u);
      }
    } else {
      // 根与四个子目录各两份、每份 64 KiB，恰好达到当前累计读取上限。
      expect(paths).toHaveLength(limits.totalFileBytes / limits.fileBytes);
      expect(readOpens()).toHaveLength(paths.length);
      expect(outputs.filter(({ name, is_error }) => name === "read_file" && !is_error)).toHaveLength(paths.length);

    }
  });
});
