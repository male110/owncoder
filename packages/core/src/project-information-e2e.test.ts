import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chatCompletion, chatCompletionStream, type ToolCall } from "@owncoder/llm";
import { BUILTIN_WORKFLOW } from "@owncoder/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeConversationStore } from "./conversation-store.ts";
import type { AskUserRequest } from "./harness/tools/types.ts";
import { VerificationEngine } from "./harness/verification.ts";
import { SessionOrchestrator } from "./index.ts";
import { PROJECT_INFORMATION_FILE, validateProjectInformation } from "./project-information.ts";
import { WorkspaceFileWatcher } from "./workspace-watcher.ts";

vi.mock("@owncoder/llm", async (original) => ({
  ...await original<typeof import("@owncoder/llm")>(),
  chatCompletion: vi.fn(), chatCompletionStream: vi.fn(), writeEventLog: vi.fn(),
  initLlmLogger: vi.fn(), registerTaskLogDir: vi.fn(), unregisterTaskLogDir: vi.fn(),
}));

const stream = vi.mocked(chatCompletionStream);
const complete = vi.mocked(chatCompletion);
const goal = "实现离线账本";
const input = `${goal}\n首阶段可以新增账目\n使用 TypeScript\n源码放在 src`;
const code = "export const ledger: string[] = [];\n";
const sourcePath = "src/ledger.ts";
const sourceLocation = `仓库定位：${sourcePath}`;
const draftFacts = { facts: [{ entry: "README.md" }] };
const workspaceBText = "# 项目架构文档 v2\n更新日期: 2024-02-29\n## 1. 项目概述\n- 工作区乙的独立约定\n";
const legacyRule = "旧规则辨识文本，不得注入";

function respond(content: string, calls?: ToolCall[]) {
  return {
    choices: [{ message: { role: "assistant", content, tool_calls: calls }, finish_reason: calls ? "tool_calls" : "stop" }],
  } as Awaited<ReturnType<typeof chatCompletionStream>>;
}

function mockExecution(edit: boolean) {
  let pendingEdit = edit;
  stream.mockImplementation(async (_ref, _messages, config) => {
    if (config?.purpose === "task_decompose") return respond(JSON.stringify({ intent: "实现当前任务", tasks: [] }));
    if (pendingEdit && config?.purpose?.startsWith("react_loop")) {
      pendingEdit = false;
      return respond("", [{ id: "write-ledger", type: "function", function: {
        name: "write_file", arguments: JSON.stringify({ file_path: sourcePath, content: code }),
      } }]);
    }
    return respond("本轮处理完毕。");
  });
}

function prompts(purpose: string) {
  const calls = stream.mock.calls.filter(([, , config]) => config?.purpose?.startsWith(purpose));
  expect(calls.length, purpose).toBeGreaterThan(0);
  return calls.map(([, messages]) => messages.map(({ content }) => content ?? "").join("\n"));
}

async function put(root: string, path: string, text: string) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

let dir: string;
let host: SessionOrchestrator;
// 键为工作区根路径，值为该根打开的会话 ID。
let sessions: Map<string, string>;
const activeSession = (root: string) => {
  const id = host.getState().activeSessionId!;
  expect(id).toBeTruthy();
  sessions.set(root, id);
  return id;
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "owncoder-project-information-e2e-"));
  sessions = new Map();
  vi.spyOn(WorkspaceFileWatcher.prototype, "start").mockImplementation(() => {});
  vi.spyOn(VerificationEngine.prototype, "verify").mockResolvedValue({
    status: "passed", passed: true, summary: "通过", suggestions: [], checks: [{
      name: "typecheck", type: "typecheck", status: "passed", passed: true, duration: 1, output: "", errors: [],
    }],
  });
  host = new SessionOrchestrator();
  const workflow = structuredClone(BUILTIN_WORKFLOW);
  const presentChanges = workflow.modes.agent.pipeline.nodes.find(({ type }) => type === "present_changes")!;
  presentChanges.params = { ...presentChanges.params, autoKeepChanges: true };
  host.setWorkflow(workflow);
  host.setLlmApiKey("test-key");
  stream.mockReset();
  complete.mockReset().mockImplementation(async (_ref, messages, config) => {
    if (config?.purpose !== "project_information_draft") {
      return respond(JSON.stringify({ updates: [{ directory: "", locations: [sourcePath] }] }));
    }
    const root: ToolCall = { id: "draft-root", type: "function", function: { name: "list_dir", arguments: '{"path":"."}' } };
    expect(config.tools?.map(({ function: fn }) => fn.name)).toEqual(["list_dir", "read_file"]);
    const results = messages.filter(({ role }) => role === "tool");
    if (!results.length) return respond("", [root]);
    expect(results).toEqual([{ role: "tool", tool_call_id: root.id, name: "list_dir", is_error: false, content: expect.any(String) }]);
    expect(messages[messages.indexOf(results[0]!) - 1]).toMatchObject({ role: "assistant", tool_calls: [root] });
    return respond(JSON.stringify(draftFacts));
  });
});

afterEach(async () => {
  try {
    await host.drainPersists();
    await host.cleanupAllSessions();
  } finally {
    vi.restoreAllMocks();
    for (const [root, sid] of sessions) closeConversationStore(root, sid);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe("项目信息宿主端到端回归", () => {
  it("有可探测文件时自动起草（不含用户输入）并自动维护补全，切换工作区不串档", async () => {
    const a = join(dir, "a");
    const b = join(dir, "b");
    const infoA = join(a, PROJECT_INFORMATION_FILE);
    const infoB = join(b, PROJECT_INFORMATION_FILE);
    await put(a, "README.md", "# 演示仓库\n");
    await put(b, PROJECT_INFORMATION_FILE, workspaceBText);
    await put(b, ".owncoder/rules/old.md", legacyRule);
    await host.openWorkspace(a, "甲");
    const id = activeSession(a);
    mockExecution(true);
    const events: string[] = [];
    const ask = vi.fn(async (request: AskUserRequest, sessionId?: string) => {
      expect(sessionId).toBe(id);
      // 全自动流程：不应再弹出项目信息确认对话框。
      throw new Error(`不应出现 askUser 调用：${request.question}`);
    });
    host.setAskUserHandler(ask);

    try {
      await host.sendMessage(input, (event) => {
        if (event.type === "warning") events.push(event.message);
        else if (event.type !== "thinking_delta" && event.type !== "assistant_delta") events.push(event.type);
      }, id);
      await expect(readFile(join(a, sourcePath), "utf8")).resolves.toBe(code);
      const savedSeed = await readFile(infoA, "utf8");
      // 用户输入不注入：草稿不含目标原文，只含探测到的目录树与概述。
      expect(savedSeed).not.toContain(goal);
      expect(savedSeed).toContain("README.md");
      expect(savedSeed).not.toContain("待核实");
      const snapshot = validateProjectInformation(savedSeed, "workspace");
      if (snapshot.status !== "available") throw new Error(snapshot.reason);
      for (const prompt of [prompts("task_decompose")[0]!, prompts("react_loop")[0]!]) {
        expect(prompt).toContain(snapshot.text);
        expect(prompt.split("【项目信息｜")).toHaveLength(2);
        expect(prompt).not.toContain("工作区乙的独立约定");
      }

      // 等待维护完成（自动落盘，无确认对话框）
      await vi.waitFor(() => expect(complete.mock.calls.map(([, , cfg]) => cfg?.purpose)).toContain("project_information_maintenance"));
      const maintenance = complete.mock.calls.find(([, , cfg]) => cfg?.purpose === "project_information_maintenance");
      expect(maintenance?.[2]?.tools).toBeUndefined();
      expect(maintenance?.[1].map(({ role }) => role)).toEqual(["system", "user"]);
      // 不应出现 maintenance_prompt 事件
      expect(events).not.toContain("maintenance_prompt");
      // 不应出现与项目信息相关的 warning 事件
      expect(events.filter((e) => e.includes("项目信息") && e.includes("未"))).toEqual([]);
      expect(ask).not.toHaveBeenCalled();


      // 维护完成后应自动写入变更
      await vi.waitFor(async () => expect(await readFile(infoA, "utf8")).toContain(sourceLocation));
      const maintained = await readFile(infoA, "utf8");
      expect(maintained).toContain(sourceLocation);

      await host.switchWorkspace(b, "乙");
      const idB = activeSession(b);
      expect(idB).not.toBe(id);
      stream.mockClear();
      await host.sendMessage("实现乙工作区的账目列表", undefined, idB);
      for (const prompt of [prompts("task_decompose")[0]!, prompts("react_loop")[0]!]) {
        expect(prompt).toContain("工作区乙的独立约定");
        expect(prompt).not.toContain(goal);
        expect(prompt).not.toContain(legacyRule);
      }
      expect(ask).not.toHaveBeenCalled();
      expect(complete.mock.calls.map(([, , cfg]) => cfg?.purpose)).toEqual([
        "project_information_draft", "project_information_draft", "project_information_maintenance",
      ]);
      await expect(readFile(infoA, "utf8")).resolves.toBe(maintained);
      await expect(readFile(infoB, "utf8")).resolves.toBe(workspaceBText);
      await expect(readFile(join(b, ".owncoder/rules/old.md"), "utf8")).resolves.toBe(legacyRule);
      await host.switchWorkspace(a, "甲");
      expect(host.getState().activeSessionId).toBe(id);
    } finally {
      // cleanup
    }
  });

  it.each([
    { name: "跳过草稿", existing: undefined },
    { name: "起草失败", existing: undefined, failed: true },
    { name: "总文件损坏", existing: "无法识别的版本" },
  ])("$name 时继续执行代码改动，不写入资料或回退到旧规则", async ({ existing, failed }) => {
    const root = join(dir, "degraded");
    const info = join(root, PROJECT_INFORMATION_FILE);
    if (existing === undefined) await mkdir(root);
    else {
      await put(root, PROJECT_INFORMATION_FILE, existing);
      await put(root, ".owncoder/rules/old.md", legacyRule);
    }
    await host.openWorkspace(root, "降级");
    const id = activeSession(root);
    mockExecution(true);
    const ask = vi.fn(async (request: AskUserRequest) => {
      // 全自动流程：不应出现项目信息确认对话框。
      throw new Error(`不应出现 askUser 调用：${request.question}`);
    });
    host.setAskUserHandler(ask);
    if (existing === undefined) {
      const normal = complete.getMockImplementation()!;
      complete.mockImplementation(async (ref, messages, opts) => {
        const response = await normal(ref, messages, opts);
        if (opts?.purpose === "project_information_draft" && messages.some(({ role }) => role === "tool")) {
          return respond(failed ? "无法解析的草稿" : "{}");
        }
        return response;
      });
    }
    await host.sendMessage(input, undefined, id);
    expect(ask).not.toHaveBeenCalled();
    expect(complete.mock.calls.map(([, , cfg]) => cfg?.purpose)).toEqual(existing === undefined
      ? ["project_information_draft", "project_information_draft"] : []);
    await expect(readFile(join(root, sourcePath), "utf8")).resolves.toBe(code);
    if (existing === undefined) await expect(readFile(info, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    else {
      await expect(readFile(info, "utf8")).resolves.toBe(existing);
      await expect(readFile(join(root, ".owncoder/rules/old.md"), "utf8")).resolves.toBe(legacyRule);
    }
    for (const prompt of [...prompts("task_decompose"), ...prompts("react_loop")]) {
      expect(prompt).not.toContain("【项目信息｜");
      expect(prompt).not.toContain(legacyRule);
      if (existing !== undefined) expect(prompt).not.toContain(existing);
    }
  });
});
