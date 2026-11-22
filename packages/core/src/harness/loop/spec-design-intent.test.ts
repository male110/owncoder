import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatCompletion, chatCompletionStream } from "@owncoder/llm";
import { BUILTIN_WORKFLOW } from "@owncoder/settings";
import { closeConversationStore } from "../../conversation-store.ts";
import { savePlannerPlan } from "../../plans.ts";
import { readFeatureState, readSpecPhase, saveSpec, writeFeatureState } from "../../specs.ts";
import { runAgentLoop } from "../loop.ts";
import type { AgentLoopOpts } from "./types.ts";

vi.mock("@owncoder/llm", async (original) => ({
  ...await original<typeof import("@owncoder/llm")>(),
  chatCompletion: vi.fn(), chatCompletionStream: vi.fn(), writeEventLog: vi.fn(),
}));
vi.mock("../../turn-rounds.ts", async (original) => ({
  ...await original<typeof import("../../turn-rounds.ts")>(),
  persistRoundReport: vi.fn(async () => null), persistRoundToolCalls: vi.fn(async () => undefined),
}));

describe("Spec 评审保存", () => {
  const complete = vi.mocked(chatCompletion);
  const stream = vi.mocked(chatCompletionStream);
  const sessionId = "spec-review";
  const feature = "login";
  const requirements = "# Login requirements\n\nR1: Users can sign in.";
  const design = "# Login design\n\n## Sign-in flow\n\n- R1: The sign-in handler validates credentials before creating a session.";
  let root: string;

  beforeEach(async () => {
    complete.mockReset();
    stream.mockReset();
    root = await fs.mkdtemp(join(tmpdir(), "owncoder-spec-review-"));
  });
  afterEach(async () => {
    closeConversationStore(root, sessionId);
    await fs.rm(root, { recursive: true, force: true });
  });

  function options(userMessage: string): AgentLoopOpts {
    return {
      mode: "spec", sessionId, workspaceRoot: root, currentFeature: feature, userMessage,
      workflow: BUILTIN_WORKFLOW, history: [], leanPipeline: true,
      index: {} as AgentLoopOpts["index"], llmApiKey: "test-key", maxIterations: 1,
      persistExperiencesOverride: async () => [], askUser: vi.fn(),
    };
  }

  function saveReply(name: string, content: string) {
    return { choices: [{ message: {
      content: "", tool_calls: [{ id: "save", type: "function", function: { name, arguments: JSON.stringify({ feature, content }) } }],
    } }] } as Awaited<ReturnType<typeof chatCompletionStream>>;
  }

  function offeredSaves() {
    return stream.mock.calls.at(-1)?.[2]?.tools?.map((tool) => tool.function.name).filter((name) =>
      ["save_spec", "save_design", "save_tasks"].includes(name)).sort();
  }

  it.each(["awaiting_spec_approval", "spec_approved"] as const)("从 %s 按主模型的工具调用保存设计和任务", async (stage) => {
    await saveSpec(root, feature, requirements, sessionId);
    await writeFeatureState(root, feature, stage, sessionId);
    await savePlannerPlan(root, sessionId, "spec", "# Old read-only plan");
    stream.mockResolvedValueOnce(saveReply("save_design", design));
    const first = options("请按这版需求写技术方案");
    await runAgentLoop(first);
    expect(offeredSaves()).toEqual(["save_design", "save_spec", "save_tasks"]);
    expect(first.askUser).not.toHaveBeenCalled();
    expect(await readSpecPhase(root, feature, "design", sessionId)).toContain(design);

    stream.mockReset();
    stream.mockResolvedValueOnce(saveReply("save_tasks", [
      "# Tasks", "- [ ] Implement login", "  - 依赖: none", "  - 文件: auth.ts",
      "  - 实现: Validate credentials", "  - 验收: Test sign-in", "  - 需求: R1",
    ].join("\n")));
    const result = await runAgentLoop(options("Break the proposal into implementation work"));
    expect(offeredSaves()).toEqual(["save_design", "save_spec", "save_tasks"]);
    expect(result.assistantText).toContain("全部执行");
    expect(await readSpecPhase(root, feature, "tasks", sessionId)).toContain("Implement login");
    expect(complete).not.toHaveBeenCalled();
  });

  it("用户未明确要求推进时，仍接受主模型的保存设计调用", async () => {
    await saveSpec(root, feature, requirements, sessionId);
    await writeFeatureState(root, feature, "awaiting_spec_approval", sessionId);
    stream.mockResolvedValueOnce(saveReply("save_design", design));

    await runAgentLoop(options("登录功能用什么技术方案比较合适？"));

    expect(await readSpecPhase(root, feature, "design", sessionId)).toContain(design);
  });

  it("需求在轮内变化时，仍能保存设计", async () => {
    await saveSpec(root, feature, requirements, sessionId);
    await writeFeatureState(root, feature, "awaiting_spec_approval", sessionId);
    const revised = `${requirements}\n\nR2: Users can sign out.`;
    const updatedDesign = `${design}\n- R2: The sign-out handler invalidates the session.`;
    stream.mockImplementationOnce(async () => {
      await saveSpec(root, feature, revised, sessionId);
      return saveReply("save_design", updatedDesign);
    });

    await runAgentLoop(options("请按最新需求写技术方案"));

    expect(await readSpecPhase(root, feature, "design", sessionId)).toContain(updatedDesign);
    expect(await readSpecPhase(root, feature, "spec", sessionId)).toContain(revised);
  });

  it("设计评审可修订设计，讨论轮没有保存调用时不推进", async () => {
    await saveSpec(root, feature, requirements, sessionId);
    await writeFeatureState(root, feature, "awaiting_spec_approval", sessionId);
    stream.mockResolvedValueOnce(saveReply("save_design", design));
    await runAgentLoop(options("请按这版需求写技术方案"));

    const revisedDesign = `${design}\n- The sign-in handler records failed attempts.`;
    stream.mockResolvedValueOnce(saveReply("save_design", revisedDesign));
    await runAgentLoop(options("请补充登录失败的处理流程"));
    expect(offeredSaves()).toEqual(["save_design", "save_spec", "save_tasks"]);
    expect(await readSpecPhase(root, feature, "design", sessionId)).toContain(revisedDesign);
    const beforeDiscussion = await readFeatureState(root, feature, sessionId);
    expect(beforeDiscussion).toMatchObject({ stage: "awaiting_design_approval" });

    stream.mockResolvedValueOnce({ choices: [{ message: { content: "任务清单会拆分实现和验证工作。" } }] } as Awaited<ReturnType<typeof chatCompletionStream>>);
    await runAgentLoop(options("下一步会做什么？先不要生成任务"));
    expect(offeredSaves()).toEqual(["save_design", "save_spec", "save_tasks"]);
    expect(await readFeatureState(root, feature, sessionId)).toEqual(beforeDiscussion);
    expect(complete).not.toHaveBeenCalled();
  });

  it("需求评审可以直接保存修订", async () => {
    await saveSpec(root, feature, requirements, sessionId);
    await writeFeatureState(root, feature, "spec_approved", sessionId);
    const revised = `${requirements}\n\nR2: Users can sign out.`;
    stream.mockResolvedValueOnce(saveReply("save_spec", revised));

    await runAgentLoop(options("请补充退出登录的需求"));

    expect(offeredSaves()).toEqual(["save_design", "save_spec", "save_tasks"]);
    expect(await fs.readFile(join(root, "docs", "login-requirement.md"), "utf8")).toContain(revised);
    expect(await readFeatureState(root, feature, sessionId)).toMatchObject({ stage: "awaiting_spec_approval" });
  });

  it("需求快照变化不阻止保存调用更新正文", async () => {
    await saveSpec(root, feature, requirements, sessionId);
    await writeFeatureState(root, feature, "awaiting_spec_approval", sessionId);
    const revised = `${requirements}\n\nR2: Users can sign out.`;
    stream.mockImplementationOnce(async () => {
      await saveSpec(root, feature, revised, sessionId);
      return saveReply("save_spec", `${requirements}\n\nR2: Users can reset their password.`);
    });

    await runAgentLoop(options("请补充重置密码的需求"));

    expect(await readSpecPhase(root, feature, "spec", sessionId)).toContain("Users can reset their password.");
  });

  it("同批次保存需求、设计和任务，不因首个文档交付而跳过后续保存", async () => {
    stream.mockResolvedValueOnce({ choices: [{ message: {
      content: "",
      tool_calls: [
        ["save_spec", requirements],
        ["save_design", design],
        ["save_tasks", "任务草稿"],
      ].map(([name, content]) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify({ feature, content }) } })),
    } }] } as Awaited<ReturnType<typeof chatCompletionStream>>);

    await runAgentLoop(options("把三份草稿都保存下来"));

    expect(await readSpecPhase(root, feature, "spec", sessionId)).toContain(requirements);
    expect(await readSpecPhase(root, feature, "design", sessionId)).toContain(design);
    expect(await readSpecPhase(root, feature, "tasks", sessionId)).toContain("任务草稿");
    expect((await readFeatureState(root, feature, sessionId))?.stage).toBe("awaiting_tasks_approval");
  });
});
