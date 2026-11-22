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
const sourceLocation = "仓库定位：src/";
const seed = { seed: { 目标: goal, 首阶段完成定义: "首阶段可以新增账目", 技术栈: "使用 TypeScript", 结构约定: "源码放在 src" } };
const workspaceBText = "# 项目信息 v1\n更新日期: 2024-02-29\n## 已确认决定\n- 工作区乙的独立约定\n";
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
  complete.mockReset().mockImplementation(async (_ref, _messages, config) => {
    const body = config?.purpose === "project_information_draft" ? seed : { updates: [{ directory: "", locations: ["src/"] }] };
    return respond(JSON.stringify(body));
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
  it("从空工作区经两次人工确认完成种子与真实改动后的补全，切换工作区不串档", async () => {
    const a = join(dir, "a");
    const b = join(dir, "b");
    const infoA = join(a, PROJECT_INFORMATION_FILE);
    const infoB = join(b, PROJECT_INFORMATION_FILE);
    await mkdir(a);
    await put(b, PROJECT_INFORMATION_FILE, workspaceBText);
    await put(b, ".owncoder/rules/old.md", legacyRule);
    await host.openWorkspace(a, "甲");
    const id = activeSession(a);
    mockExecution(true);
    let initialPreview: string | undefined;
    let answerMaintenance: (() => void) | undefined;
    const events: string[] = [];
    const ask = vi.fn(async (request: AskUserRequest, sessionId?: string) => {
      expect(sessionId).toBe(id);
      if (request.afterTurn) {
        events.push("maintenance_prompt");
        return new Promise<string>((resolve) => { answerMaintenance = () => resolve(request.options[0]!.value); });
      }
      await expect(readFile(infoA, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(join(a, sourcePath), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(stream).not.toHaveBeenCalled();
      initialPreview = request.question;
      return request.options[0]!.value;
    });
    host.setAskUserHandler(ask);

    try {
      await host.sendMessage(input, (event) => events.push(event.type === "warning" ? event.message : event.type), id);
      await expect(readFile(join(a, sourcePath), "utf8")).resolves.toBe(code);
      const savedSeed = await readFile(infoA, "utf8");
      expect(initialPreview).toContain(savedSeed);
      expect(savedSeed).not.toContain("仓库定位：");
      const snapshot = validateProjectInformation(savedSeed, "workspace");
      if (snapshot.status !== "available") throw new Error(snapshot.reason);
      for (const prompt of [prompts("task_decompose")[0]!, prompts("react_loop")[0]!]) {
        expect(prompt).toContain(snapshot.text);
        expect(prompt.split("【项目信息｜")).toHaveLength(2);
        expect(prompt).not.toContain("工作区乙的独立约定");
      }

      await vi.waitFor(() => expect(complete.mock.calls.map(([, , cfg]) => cfg?.purpose), events.join(" | ")).toContain("project_information_maintenance"));
      await vi.waitFor(() => expect(answerMaintenance, events.join(" | ")).toBeDefined());
      expect(ask).toHaveBeenCalledTimes(2);
      expect(ask.mock.calls[1]![0].question).toContain(sourceLocation);
      expect(VerificationEngine.prototype.verify).toHaveBeenCalledWith([sourcePath]);
      expect(events).toContain("turn_complete");
      expect(events.indexOf("turn_complete")).toBeLessThan(events.indexOf("maintenance_prompt"));
      await expect(readFile(infoA, "utf8")).resolves.toBe(savedSeed);
      answerMaintenance?.();
      await vi.waitFor(async () => expect(await readFile(infoA, "utf8")).toContain(sourceLocation));
      const maintained = await readFile(infoA, "utf8");
      expect(ask.mock.calls[1]![0].question).toContain(maintained);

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
      expect(ask).toHaveBeenCalledTimes(2);
      expect(complete.mock.calls.map(([, , cfg]) => cfg?.purpose)).toEqual(["project_information_draft", "project_information_maintenance"]);
      await expect(readFile(infoA, "utf8")).resolves.toBe(maintained);
      await expect(readFile(infoB, "utf8")).resolves.toBe(workspaceBText);
      await expect(readFile(join(b, ".owncoder/rules/old.md"), "utf8")).resolves.toBe(legacyRule);
      await host.switchWorkspace(a, "甲");
      expect(host.getState().activeSessionId).toBe(id);
    } finally {
      answerMaintenance?.();
    }
  });

  it.each([
    { name: "跳过草稿", existing: undefined },
    { name: "总文件损坏", existing: "无法识别的资料版本" },
  ])("$name 时继续执行代码改动，不写入资料或回退到旧规则", async ({ existing }) => {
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
      expect(request.afterTurn).not.toBe(true);
      await expect(readFile(info, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      return request.options.find(({ label }) => label === "跳过")!.value;
    });
    host.setAskUserHandler(ask);
    await host.sendMessage(input, undefined, id);
    expect(ask).toHaveBeenCalledTimes(existing === undefined ? 1 : 0);
    expect(complete.mock.calls.map(([, , cfg]) => cfg?.purpose)).toEqual(existing === undefined ? ["project_information_draft"] : []);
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
