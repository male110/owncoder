import { link, mkdir, mkdtemp, open, opendir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatCompletion, type ChatMessage, type ToolCall } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AskUserRequest } from "./harness/tools/types.ts";
import { DRAFT_EXPLORATION_LIMITS as limits } from "./project-information-draft-exploration.ts";
import { createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import { PROJECT_INFORMATION_FILE, readWorkspaceProjectInformation } from "./project-information.ts";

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
const defaultSeed = { seed: { 目标: goal, 首阶段完成定义: "首阶段可以新增账目", 技术栈: "使用 TypeScript", 结构约定: "源码放在 src" } };
const childDraft = {
  directory: "apps/ui", id: "ui", name: "界面", responsibility: "处理账目表单", whenToRead: "修改界面时", facts: [{ entry: "form.ts" }],
};

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), "owncoder-project-draft-"));
  vi.resetAllMocks();
  modelOutput(defaultSeed);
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

  it("空项目自动保存四类有原文依据的种子，不询问用户；同回合只运行一次", async () => {
    modelOutput({ ...defaultSeed, facts: [{ entry: "README.md" }], children: [{ directory: "fake" }] });
    const ask = vi.fn(approve);
    const run = coordinator(ask);
    const result = run(draftRequest);
    expect(run(draftRequest)).toBe(result);
    await expect(result).resolves.toEqual({ status: "saved", created: [PROJECT_INFORMATION_FILE] });
    const saved = await readFile(target(), "utf8");
    expect(saved).toContain("目标：建立离线记账项目");
    expect(saved).toContain("技术栈：使用 TypeScript");
    expect(saved).toContain("结构约定：源码放在 src");
    expect(saved).not.toContain("README.md");
    expect(saved).not.toContain("验证命令");
    expect(chatCompletion).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[0]?.[1].map(({ role }) => role)).toEqual(["system", "user"]);
    expect(ask).not.toHaveBeenCalled();
    expect(await readdir(join(workspaceRoot, ".owncoder"))).toEqual(["project-information.md"]);
  });

  it("已有项目按需读取代表文件、脱敏并区分事实、原文决定和拟议冲突", async () => {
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
    });
    await expect(coordinator(approve)(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(JSON.stringify(complete.mock.calls[1]?.[1])).not.toContain("长期禁止联网");
    expect(complete).toHaveBeenCalledTimes(3);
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
    await expect(coordinator(ask)({ ...draftRequest, relatedDirectories: ["apps/ui", "../escape", "linked-app"] }))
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
    await expect(coordinator(approve)({ ...draftRequest, relatedDirectories: ["apps/ui"] }))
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


describe("草拟工具协议、停止与发布", () => {
  const seed = () => respond(JSON.stringify(defaultSeed));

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
    steps(seed(), respond("不是最终稿", [list()]), seed());
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(toolResults(3, [list()])[0]?.is_error).toBe(false);
    expect(JSON.stringify(complete.mock.calls[2]?.[1])).not.toContain("不是最终稿");
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it.each([
    { name: "显式跳过", final: respond("{}"), status: "skipped" },
    { name: "空文本", final: respond(""), status: "skipped" },
    { name: "非法格式", final: respond("无效 JSON"), status: "failed" },
    { name: "仍请求工具", final: respond(null, [list(".", "late")]), status: "skipped" },
  ])("不发布无工具收尾的$name 响应", async ({ final, status }) => {
    const badBatch = Array.from({ length: 5 }, (_, i) => list(".", `too-many-${i}`));
    steps(respond(null, [list()]), respond(JSON.stringify(defaultSeed), badBatch), final);
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status });
    expect(complete).toHaveBeenCalledTimes(3);
    expect(complete.mock.calls[2]?.[2]?.tools).toBeUndefined();
    expect(opendir).toHaveBeenCalledOnce();
    expect(JSON.stringify(complete.mock.calls[2]?.[1])).not.toContain("too-many");
    await expectMissing();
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
    const root = list(".", "call_0");
    const repeat = list(".", "call_0");
    steps(respond(null, [root]), respond(null, [repeat]), seed());
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    const history = complete.mock.calls[2]![1];
    const ids = history.filter(({ role }) => role === "tool").map(({ tool_call_id }) => tool_call_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    const assistantIDs = history.flatMap(({ tool_calls }) => tool_calls?.map(({ id }) => id) ?? []);
    expect(assistantIDs).toEqual(ids);
  });

  it("失败工具也消耗 15 次总额度，之后只调用一次无工具收尾", async () => {
    const failures = Array.from({ length: 14 }, (_, i) => call(`unknown-${i}`, "no_such_tool", {}));
    const batches = [[list(), ...failures.slice(0, 3)], failures.slice(3, 7), failures.slice(7, 11), failures.slice(11)];
    steps(...batches.map((batch) => respond(null, batch)), seed());
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "saved" });
    expect(complete).toHaveBeenCalledTimes(5);
    expect(complete.mock.calls[4]?.[2]?.tools).toBeUndefined();
    const tools = complete.mock.calls[4]?.[1].filter(({ role }) => role === "tool");
    expect(tools).toHaveLength(limits.toolAttempts);
    expect(tools?.filter(({ is_error }) => is_error)).toHaveLength(14);
  });

  it("批次超过剩余额度时整批拒绝，不截取并执行其中一部分", async () => {
    const failures = Array.from({ length: 13 }, (_, i) => call(`attempt-${i}`, "unknown_tool", {}));
    const initial = [[list(), ...failures.slice(0, 3)], failures.slice(3, 7), failures.slice(7, 11), failures.slice(11)];
    const rejected = [list("src", "would-list"), list(".", "would-repeat")];
    await mkdir(join(workspaceRoot, "src"));
    steps(...initial.map((batch) => respond(null, batch)), respond(null, rejected), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(complete).toHaveBeenCalledTimes(6);
    expect(complete.mock.calls[5]?.[2]?.tools).toBeUndefined();
    expect(complete.mock.calls[5]?.[1].filter(({ role }) => role === "tool")).toHaveLength(14);
    expect(opendir).toHaveBeenCalledOnce();
  });

  it("第八次模型调用保留给无工具收尾，拒绝第八轮的工具请求", async () => {
    steps(respond(null, [list()]), ...Array.from({ length: 6 }, (_, i) => respond(null, [list(".", `repeat-${i}`)])),
      respond(JSON.stringify(defaultSeed), [list(".", "final-tool")]));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(complete).toHaveBeenCalledTimes(8);
    expect(complete.mock.calls.map(([, , opts]) => !!opts?.tools)).toEqual([true, true, true, true, true, true, true, false]);
    expect(opendir).toHaveBeenCalledOnce();
    await expectMissing();
  });

  it("无法解析的参数、未知工具与 I/O 失败只回送短错误", async () => {
    await writeFile(join(workspaceRoot, "config.ts"), "文件正文");
    vi.mocked(open).mockRejectedValueOnce(new Error(`I/O 错误：${workspaceRoot}`));
    const malformed = list(".", "bad-json");
    malformed.function.arguments = "{bad";
    const oversized = call("large-arg", "list_dir", { path: "x".repeat(limits.argumentBytes) });
    const batch = [malformed, oversized, call("unknown", "unknown_tool", {}), read("config.ts", "io-failure")];
    steps(respond(null, [list()]), respond(null, batch), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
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

  it("60 秒总时限适用于无工具收尾，超时不会发布", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    try {
      steps(respond(null, [list()]), respond(null, Array.from({ length: 5 }, (_, i) => list(".", `large-${i}`))), async () => {
        deadline.abort(new DOMException("超时", "TimeoutError"));
        return seed();
      });
      await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "failed", reason: "项目信息草拟超时", created: [] });
      expect(timeout).toHaveBeenCalledWith(60_000);
      expect(complete.mock.calls[2]?.[2]?.tools).toBeUndefined();
      expect(link).not.toHaveBeenCalled();
      await expectMissing();
    } finally {
      timeout.mockRestore();
    }
  });

  it("已存在有效文件不调用模型；起草期间新建的文件不被覆盖", async () => {
    const other = "# 项目信息 v1\n更新日期: 2025-01-01\n## 已确认决定\n- 并发创建的工作区约定\n";
    steps(respond(null, [list()]), async () => {
      await mkdir(join(workspaceRoot, ".owncoder"));
      await writeFile(target(), other);
      return seed();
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
    await expect(coordinator()({ ...draftRequest, relatedDirectories: ["apps/ui"] })).resolves.toMatchObject({ status: "skipped" });
    expect(toolResults(2, early).map(({ is_error }) => is_error)).toEqual([true, false, true]);
    expect(toolResults(3, nested).map(({ is_error }) => is_error)).toEqual([false, false, false]);
    expect(toolResults(3, nested)[2]?.content).toContain("表单正文");
  });

  it("拒绝绝对路径、父路径、盘符相对路径、UNC 以及 ADS", async () => {
    const paths = [join(workspaceRoot, "a.txt"), "../a.txt", "C:a.txt", "\\\\server\\share\\a.txt", "a.txt:stream"];
    await writeFile(join(workspaceRoot, "a.txt"), "不应回送正文");
    const batch = paths.map((path, i) => read(path, `bad-path-${i}`));
    steps(respond(null, [list()]), respond(null, batch.slice(0, 4)), respond(null, batch.slice(4)), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    const replies = [...toolResults(3, batch.slice(0, 4)), ...toolResults(4, batch.slice(4))];
    expect(replies.map(({ is_error, content }) => [is_error, content])).toEqual(paths.map(() => [true, "需要安全有效的工作区相对路径"]));
    expect(open).not.toHaveBeenCalled();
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
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(toolResults(4, [file])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("链接") });
    expect(open).not.toHaveBeenCalled();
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
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(toolResults(3, [call])[0]).toMatchObject({ is_error: true, content: expect.stringContaining("链接") });
    expect(open).not.toHaveBeenCalled();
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
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(toolResults(3, denied).map(({ is_error, content }) => [is_error, content])).toEqual([
      [true, expect.stringContaining("大小上限")], [true, "无法读取目录或文件"],
      [true, expect.stringContaining("代表文件额度")], [false, expect.stringContaining("lines.txt")],
    ]);
    const [text, repeat, invalid] = toolResults(4, range);
    expect(text).toMatchObject({ is_error: false, content: expect.stringContaining("第二行") });
    expect(text?.content).not.toMatch(/第一行|第三行/u);
    expect(repeat).toMatchObject({ is_error: true, content: expect.stringContaining("已尝试") });
    expect(invalid).toMatchObject({ is_error: true, content: expect.stringContaining("整数") });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("只回送请求范围内最多 120 行，超出工具范围的行数被拒绝", async () => {
    const lines = Array.from({ length: limits.fileLines + 3 }, (_, i) => `行-${i + 1}`);
    for (const file of ["lines.txt", "bad.txt"]) await writeFile(join(workspaceRoot, file), lines.join("\n"));
    const batch = [read("lines.txt", "max-lines", 2, limits.fileLines), read("bad.txt", "over-lines", 1, limits.fileLines + 1)];
    steps(respond(null, [list()]), respond(null, batch), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    const [valid, invalid] = toolResults(3, batch);
    expect(valid?.is_error).toBe(false);
    const returned = valid?.content?.split("\n");
    expect(returned).toHaveLength(limits.fileLines);
    expect(returned?.at(0)).toMatch(/行-2$/u);
    expect(returned?.at(-1)).toMatch(/行-121$/u);
    expect(invalid).toMatchObject({ is_error: true, content: expect.stringContaining("整数") });
    expect(open).toHaveBeenCalledOnce();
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
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(scanned).toBe(limits.scannedEntries);
    expect(open).not.toHaveBeenCalled();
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
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
    expect(open).not.toHaveBeenCalled();
  });

  it("目录预算最多允许四个子目录，不会打开第五个已发现的子目录", async () => {
    const dirs = ["d0", "d1", "d2", "d3", "d4"];
    for (const dir of dirs) await mkdir(join(workspaceRoot, dir));
    const four = dirs.slice(0, 4).map((dir) => list(dir, dir));
    const extra = list(dirs[4], "dir-limit");
    steps(respond(null, [list()]), respond(null, four), respond(null, [extra]), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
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
      : [[list()], dirsBatch, reads.slice(0, 4), reads.slice(4, 8), reads.slice(8)];
    steps(...batches.map((batch) => respond(null, batch)), respond("{}"));
    await expect(coordinator()(draftRequest)).resolves.toMatchObject({ status: "skipped" });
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
      expect(open).toHaveBeenCalledTimes(paths.length);
      expect(outputs.filter(({ name, is_error }) => name === "read_file" && !is_error)).toHaveLength(paths.length);

    }
  });
});
