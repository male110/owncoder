import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatCompletion } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskUserRequest } from "./harness/tools/types.ts";
import { createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import { PROJECT_INFORMATION_FILE, readWorkspaceProjectInformation } from "./project-information.ts";

vi.mock("@owncoder/llm", () => ({ chatCompletion: vi.fn() }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, link: vi.fn(fs.link) };
});

let workspaceRoot: string;
const model = {} as ModelRef;
const goal = "建立离线记账项目";
const draftRequest = { model, effectiveInput: `${goal}\n首阶段可以新增账目\n使用 TypeScript\n源码放在 src` };
const approve = async (request: AskUserRequest) => request.options[0]!.value;
const coordinator = (askUser?: (request: AskUserRequest) => Promise<string>, signal?: AbortSignal) =>
  createProjectInformationDraftCoordinator({ workspaceRoot, sessionId: "session-a", turnId: "turn-1", askUser, signal });
const target = () => join(workspaceRoot, PROJECT_INFORMATION_FILE);
const modelOutput = (output: object) => {
  vi.mocked(chatCompletion).mockResolvedValue({
    choices: [{ message: { role: "assistant", content: JSON.stringify(output) } }],
  } as Awaited<ReturnType<typeof chatCompletion>>);
};
const defaultSeed = { seed: { 目标: goal, 首阶段完成定义: "首阶段可以新增账目", 技术栈: "使用 TypeScript", 结构约定: "源码放在 src" } };
const childDraft = {
  directory: "apps/ui", id: "ui", name: "界面", responsibility: "处理账目表单", whenToRead: "修改界面时", facts: [{ entry: "form.ts" }],
};

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), "owncoder-project-draft-"));
  vi.clearAllMocks();
  modelOutput(defaultSeed);
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(workspaceRoot, { recursive: true, force: true });
});

async function addChild() {
  await mkdir(join(workspaceRoot, "apps/ui"), { recursive: true });
  await writeFile(join(workspaceRoot, "apps/ui/form.ts"), "export {};\n");
  modelOutput({ children: [childDraft] });
}

async function expectMissing() {
  await expect(readFile(target(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
}

describe("Agent 项目信息草稿", () => {
  it("无有效意图或确认桥时不调用模型、不起草；无有用内容不生成占位", async () => {
    const ask = vi.fn(approve);
    await expect(coordinator(ask)({ model, effectiveInput: "  " })).resolves.toMatchObject({ status: "skipped" });
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(chatCompletion).not.toHaveBeenCalled();
    modelOutput({ pending: ["尚未决定"] });
    await expect(coordinator(ask)(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(ask).not.toHaveBeenCalled();
    expect(await readdir(workspaceRoot)).toEqual([]);
  });

  it("空项目只展示并保存四类有原文依据的种子；同回合只确认一次", async () => {
    modelOutput({ ...defaultSeed, facts: [{ entry: "README.md" }], children: [{ directory: "fake" }] });
    const ask = vi.fn(async (request: AskUserRequest) => {
      expect(await readdir(workspaceRoot)).toEqual([]);
      expect(request.allowFreeText).toBe(false);
      expect(request.options.map(({ label }) => label)).toEqual(["确认保存", "跳过"]);
      expect(request.question).toContain("目标：建立离线记账项目");
      expect(request.question).toContain("首阶段完成定义：首阶段可以新增账目");
      expect(request.question).not.toContain("README.md");
      return approve(request);
    });
    const run = coordinator(ask);
    const result = run(draftRequest);
    expect(run(draftRequest)).toBe(result);
    await expect(result).resolves.toEqual({ status: "saved", created: [PROJECT_INFORMATION_FILE] });
    const saved = await readFile(target(), "utf8");
    expect(ask.mock.calls[0]![0].question).toContain(saved);
    expect(saved).toContain("技术栈：使用 TypeScript");
    expect(saved).toContain("结构约定：源码放在 src");
    expect(saved).not.toContain("验证命令");
    expect(chatCompletion).toHaveBeenCalledOnce();
    expect(vi.mocked(chatCompletion).mock.calls[0]![2]?.tools).toBeUndefined();
    expect(ask).toHaveBeenCalledOnce();
    expect(await readdir(join(workspaceRoot, ".owncoder"))).toEqual(["project-information.md"]);
  });

  it("已有项目区分事实、原文决定和拟议冲突；AGENTS 优先，参考文件不被改写", async () => {
    const agents = "长期禁止联网\nAPI key: sk-abcdefghijklmnopqrstuvwxyz\n";
    const claude = "需要联网\n补充离线缓存方案\n";
    await writeFile(join(workspaceRoot, "AGENTS.md"), agents);
    await writeFile(join(workspaceRoot, "CLAUDE.md"), claude);
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput({ facts: [{ entry: "config.ts" }], decisions: ["源码放在 src"], proposals: ["离线缓存方案"],
      conflicts: ["AGENTS.md 禁止联网，与 CLAUDE.md 要求联网冲突"] });
    await expect(coordinator(approve)(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const messages = vi.mocked(chatCompletion).mock.calls[0]![1];
    expect(messages[0]?.content).toContain("AGENTS.md 为主，CLAUDE.md 只补充无冲突信息");
    const payload = JSON.parse(String(messages[1]?.content));
    expect(payload.workspace.references.map(({ name }: { name: string }) => name)).toEqual(["AGENTS.md", "CLAUDE.md"]);
    expect(JSON.stringify(payload)).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    const saved = await readFile(target(), "utf8");
    expect(saved).toContain("## 可核实事实\n- 仓库定位：config.ts");
    expect(saved).toContain("## 已确认决定\n- 源码放在 src");
    expect(saved).toContain("拟议：离线缓存方案");
    expect(saved).toContain("冲突待确认：");
    expect(await readWorkspaceProjectInformation(workspaceRoot)).toMatchObject({ status: "available", text: expect.not.stringContaining("需要联网") });
    expect(await readFile(join(workspaceRoot, "AGENTS.md"), "utf8")).toBe(agents);
    expect(await readFile(join(workspaceRoot, "CLAUDE.md"), "utf8")).toBe(claude);
  });

  it.each([
    ["未核实的仓库事实", { facts: [{ entry: "pnpm test" }] }],
    ["缺少用户依据的参考约束", { decisions: ["必须联网"] }],
    ["模型输出疑似密钥", { proposals: ["token: ghp_abcdefghijklmnopqrstuvwxyz"] }],
    ["超限正文", { proposals: ["甲".repeat(2900)] }],
  ])("不提交%s", async (_title, output) => {
    const ask = vi.fn(approve);
    await writeFile(join(workspaceRoot, "config.ts"), "export {};\n");
    modelOutput(output);
    await expect(coordinator(ask)(draftRequest)).resolves.toMatchObject({ status: "failed", created: [] });
    expect(ask).not.toHaveBeenCalled();
    await expectMissing();
  });

  it.each(["skip", "", "确认保存", "save_project_information:旧草稿"])("答案 %j 不构成确认", async (answer) => {
    await expect(coordinator(async () => answer)(draftRequest)).resolves.toEqual({ status: "skipped", created: [] });
    await expectMissing();
  });

  it("宿主失联与等待超时均不写入", async () => {
    await expect(coordinator(async () => { throw new Error("宿主失联"); })(draftRequest)).resolves.toMatchObject({ status: "failed", created: [] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let opened!: () => void;
    const displayed = new Promise<void>((resolve) => { opened = resolve; });
    const run = coordinator(() => { opened(); return new Promise(() => {}); })(draftRequest);
    await displayed;
    await vi.advanceTimersByTimeAsync(300_000);
    await expect(run).resolves.toEqual({ status: "skipped", created: [] });
    await expectMissing();
  });

  it("随回合中止结束等待，忽略迟到的明确确认", async () => {
    const controller = new AbortController();
    let acknowledge!: () => void;
    let opened!: () => void;
    const displayed = new Promise<void>((resolve) => { opened = resolve; });
    const run = coordinator((req) => new Promise<string>((resolve) => {
      acknowledge = () => resolve(req.options[0]!.value);
      opened();
    }), controller.signal)(draftRequest);
    await displayed;
    controller.abort();
    await expect(run).resolves.toEqual({ status: "aborted", created: [] });
    acknowledge();
    await expectMissing();
  });

  it("确认期间已有文件不覆盖", async () => {
    const ask = async (req: AskUserRequest) => {
      await mkdir(join(workspaceRoot, ".owncoder"));
      await writeFile(target(), "并发写入内容");
      return approve(req);
    };
    await expect(coordinator(ask)(draftRequest)).resolves.toMatchObject({ status: "failed", created: [] });
    expect(await readFile(target(), "utf8")).toBe("并发写入内容");
    expect(link).not.toHaveBeenCalled();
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
    const controller = new AbortController();
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementationOnce(async (source, destination) => {
      await fs.link(source, destination);
      controller.abort();
    });
    await expect(coordinator(approve, controller.signal)(draftRequest))
      .resolves.toEqual({ status: "saved", created: [PROJECT_INFORMATION_FILE] });
    expect(await readFile(target(), "utf8")).toContain(goal);
  });

  it("发布失败后不留目标或临时文件", async () => {
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("发布失败"), { code: "EACCES" }));
    await expect(coordinator(approve)(draftRequest)).resolves.toMatchObject({ status: "failed", created: [] });
    await expectMissing();
    expect(await readdir(join(workspaceRoot, ".owncoder"))).toEqual([]);
  });

  it("仅查看相关根，完整展示组内文件并在总索引之前发布子文件", async () => {
    await addChild();
    await writeFile(join(workspaceRoot, "apps/ui/CLAUDE.md"), "界面约定");
    await mkdir(join(workspaceRoot, "apps/other"));
    await writeFile(join(workspaceRoot, "apps/other/AGENTS.md"), "无关项目正文");
    await symlink(join(workspaceRoot, "apps/other"), join(workspaceRoot, "linked-app"), "junction");
    const ask = vi.fn(approve);
    const child = `apps/ui/${PROJECT_INFORMATION_FILE}`;
    await expect(coordinator(ask)({ ...draftRequest, relatedDirectories: ["apps/ui", "../escape", "linked-app"] }))
      .resolves.toEqual({ status: "saved", created: [child, PROJECT_INFORMATION_FILE] });
    const payload = String(vi.mocked(chatCompletion).mock.calls[0]![1][1]?.content);
    expect(payload).toContain("界面约定");
    expect(payload).not.toContain("无关项目正文");
    expect(ask.mock.calls[0]![0].question).toContain(await readFile(join(workspaceRoot, child), "utf8"));
    expect(ask.mock.calls[0]![0].question).toContain(await readFile(target(), "utf8"));
    expect(vi.mocked(link).mock.calls.map(([, destination]) => destination)).toEqual([join(workspaceRoot, child), target()]);
  });

  it("确认期间替换子项目目录时不向新作用域发布", async () => {
    await addChild();
    const ask = async (req: AskUserRequest) => {
      await rename(join(workspaceRoot, "apps/ui"), join(workspaceRoot, "apps/original"));
      await mkdir(join(workspaceRoot, "apps/ui"));
      return approve(req);
    };
    await expect(coordinator(ask)({ ...draftRequest, relatedDirectories: ["apps/ui"] }))
      .resolves.toMatchObject({ status: "failed", created: [] });
    await expectMissing();
    expect(await readdir(join(workspaceRoot, "apps/ui"))).toEqual([]);
  });

  it("总索引发布失败时如实报告已创建的子文件", async () => {
    await addChild();
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementationOnce(fs.link).mockRejectedValueOnce(new Error("总索引发布失败"));
    const child = `apps/ui/${PROJECT_INFORMATION_FILE}`;
    await expect(coordinator(approve)({ ...draftRequest, relatedDirectories: ["apps/ui"] }))
      .resolves.toMatchObject({ status: "failed", created: [child] });
    expect(await readFile(join(workspaceRoot, child), "utf8")).toContain("仓库定位：form.ts");
    await expectMissing();
  });

  it("子文件发布失败不得创建有效总索引", async () => {
    await addChild();
    vi.mocked(link).mockRejectedValueOnce(new Error("子文件发布失败"));
    await expect(coordinator(approve)({ ...draftRequest, relatedDirectories: ["apps/ui"] }))
      .resolves.toMatchObject({ status: "failed", created: [] });
    await expectMissing();
    expect(link).toHaveBeenCalledOnce();
  });
});
