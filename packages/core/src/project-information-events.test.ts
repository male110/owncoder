import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCompletionStream } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { prepareTurnProjectInformation } from "./harness/loop/project-information-preflight.ts";
import type { AgentLoopOpts, TurnEventInput } from "./harness/loop/types.ts";
import { createProjectInformationDraftCoordinator } from "./project-information-draft.ts";
import { readWorkspaceProjectInformation } from "./project-information.ts";

vi.mock("@owncoder/llm", async (original) => ({ ...await original<typeof import("@owncoder/llm")>(), chatCompletionStream: vi.fn() }));

let root: string;
beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), "owncoder-pi-events-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("起草期间通过既有回合通道透出阶段、思考与只读工具事件", async () => {
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "main.ts"), "export {};\n");
  const events: TurnEventInput[] = [];
  vi.mocked(chatCompletionStream).mockImplementation(async (_model, messages, config) => {
    config?.onThinkingDelta?.("先看根目录");
    const round = messages.filter(({ role }) => role === "assistant").length;
    const message = round === 0
      ? { role: "assistant", content: null, tool_calls: [{ id: "root", type: "function" as const,
        function: { name: "list_dir", arguments: JSON.stringify({ path: "." }) } }] }
      : { role: "assistant", content: JSON.stringify({ workspace: { overview: ["演示仓库"] }, facts: [{ entry: "src/" }] }) };
    return { choices: [{ message }] } as Awaited<ReturnType<typeof chatCompletionStream>>;
  });
  const opts = {
    workspaceRoot: root, sessionId: "s", turnId: "t", userMessage: "介绍这个项目",
    onEvent: (ev: TurnEventInput) => events.push(ev),
    loadProjectInformationSnapshot: () => readWorkspaceProjectInformation(root),
    draftProjectInformation: createProjectInformationDraftCoordinator({
      workspaceRoot: root, sessionId: "s", turnId: "t",
      onEvent: (ev: TurnEventInput) => events.push(ev),
    }),
  } as unknown as AgentLoopOpts;
  expect(await prepareTurnProjectInformation(opts, {} as ModelRef, true)).toEqual({ status: "drafted", pending: [] });
  const snapshot = opts.projectInformationSnapshot;
  expect(snapshot?.status).toBe("available");
  if (snapshot?.status === "available") {
    expect(snapshot.text).toMatch(/^# .+ 架构与代码生成约定$/mu);
    expect(snapshot.text).toContain("## 概览与依赖方向");
    expect(snapshot.text).not.toContain("仓库定位：");
  }

  const types = events.map(({ type }) => type);
  expect(types[0]).toBe("stage_start");
  expect(events[0]).toMatchObject({ nodeType: "project_information", label: "生成项目信息" });
  expect(types).toContain("thinking_delta");
  const start = events.find((ev) => ev.type === "tool_start");
  expect(start).toMatchObject({ name: "list_dir", args: { path: "." } });
  const end = events.find((ev) => ev.type === "tool_end");
  expect(end).toMatchObject({ name: "list_dir", ok: true });
  const done = events.find((ev) => ev.type === "stage_done");
  expect(done).toMatchObject({ nodeType: "project_information", ok: true });
  // 阶段事件成对且 id 一致，renderer 才能正确覆盖/清除 liveStatus。
  expect((events[0] as { id: string }).id).toBe((done as { id: string }).id);
  expect(events.some(({ type }) => type === "warning")).toBe(false);
});
