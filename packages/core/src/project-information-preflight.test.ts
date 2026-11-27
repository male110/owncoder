import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PROJECT_INFORMATION_PENDING_SECTION } from "./project-information.ts";
import {
  pendingProjectInformationSections,
  prepareTurnProjectInformation,
  resetProjectInformationPreflightState,
} from "./harness/loop/project-information-preflight.ts";
import type { AgentLoopOpts } from "./harness/loop/types.ts";

const PARTIAL_DOC = `# 项目架构文档 v2
更新日期: 2024-01-01
- 项目名称：demo
## 1. 项目概述
- 演示仓库
## ${PROJECT_INFORMATION_PENDING_SECTION}
- 章节「3. 完整目录 & 包说明」因注入预算不足未完整生成，待后续补写
`;

let root: string;
beforeEach(async () => {
  resetProjectInformationPreflightState();
  root = await mkdtemp(join(tmpdir(), "owncoder-pi-preflight-"));
  await mkdir(join(root, ".owncoder"), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function opts(events: { type: string; message?: string }[]) {
  const draft = vi.fn(async () => ({ status: "saved", created: [".owncoder/project-information.md"] }));
  return { draft, options: {
    workspaceRoot: root, sessionId: "s", turnId: "t", userMessage: "介绍这个项目",
    draftProjectInformation: draft, onEvent: (event: { type: string }) => events.push(event),
    loadProjectInformationSnapshot: async () => undefined,
  } as unknown as AgentLoopOpts };
}

it("总档缺失时起草并返回 drafted", async () => {
  const events: { type: string; message?: string }[] = [];
  const { draft, options } = opts(events);
  const result = await prepareTurnProjectInformation(options, {} as never, true);
  expect(result.status).toBe("drafted");
  expect(draft).toHaveBeenCalledTimes(1);
});

it("历史哨兵总档判为 partial，并持续补写", async () => {
  await writeFile(join(root, ".owncoder", "project-information.md"), PARTIAL_DOC);
  const events: { type: string; message?: string }[] = [];
  const { draft, options } = opts(events);
  const first = await prepareTurnProjectInformation(options, {} as never, true);
  expect(first.status).toBe("partial");
  expect(first.pending).toEqual(["3. 完整目录 & 包说明"]);
  expect(pendingProjectInformationSections(root)).toEqual(["3. 完整目录 & 包说明"]);
  expect(draft).toHaveBeenCalledTimes(1);
  const second = await prepareTurnProjectInformation(options, {} as never, true);
  expect(second.status).toBe("partial");
  expect(draft).toHaveBeenCalledTimes(2);
});

it("不设跨轮起草上限：连续多轮仍持续尝试补写", async () => {
  await writeFile(join(root, ".owncoder", "project-information.md"), PARTIAL_DOC);
  const events: { type: string; message?: string }[] = [];
  const { draft, options } = opts(events);
  for (let turn = 0; turn < 4; turn++) await prepareTurnProjectInformation(options, {} as never, true);
  expect(draft).toHaveBeenCalledTimes(4);
  // 不再有任何「已达上限」类文案。
  expect(events.filter((event) => event.message?.includes("已达"))).toHaveLength(0);
});

it("起草失败时不因次数停止尝试，每轮都给出说明性 warning", async () => {
  const events: { type: string; message?: string }[] = [];
  const draft = vi.fn(async () => ({ status: "failed", created: [], reason: "模型未返回可校验的草稿格式" }));
  const options = {
    workspaceRoot: root, sessionId: "s", turnId: "t", userMessage: "介绍这个项目",
    draftProjectInformation: draft, onEvent: (event: { type: string }) => events.push(event),
    loadProjectInformationSnapshot: async () => undefined,
  } as unknown as AgentLoopOpts;
  let last;
  for (let turn = 0; turn < 4; turn++) last = await prepareTurnProjectInformation(options, {} as never, true);
  expect(draft).toHaveBeenCalledTimes(4);
  expect(last?.status).toBe("failed");
  expect(events.filter((event) => event.message?.includes("未能完整生成"))).toHaveLength(4);
  expect(events.filter((event) => event.message?.includes("已达起草上限"))).toHaveLength(0);
});

it("哨兵总档存在且起草器按不覆盖原则静默跳过时，判为 partial 且待补章节仍可见", async () => {
  await writeFile(join(root, ".owncoder", "project-information.md"), PARTIAL_DOC);
  const events: { type: string; message?: string }[] = [];
  // 起草器对已存在总档返回 skipped 且无 reason（不覆盖现有资料）。
  const draft = vi.fn(async () => ({ status: "skipped", created: [] }));
  const options = {
    workspaceRoot: root, sessionId: "s", turnId: "t", userMessage: "介绍这个项目",
    draftProjectInformation: draft, onEvent: (event: { type: string }) => events.push(event),
    loadProjectInformationSnapshot: async () => undefined,
  } as unknown as AgentLoopOpts;
  const first = await prepareTurnProjectInformation(options, {} as never, true);
  expect(first.status).toBe("partial");
  expect(first.pending).toEqual(["3. 完整目录 & 包说明"]);
  expect(events.filter((event) => event.type === "warning" && event.message?.includes("部分生成"))).toHaveLength(1);
  for (let turn = 0; turn < 3; turn++) await prepareTurnProjectInformation(options, {} as never, true);
  expect(draft).toHaveBeenCalledTimes(4);
});

it("多子项目总档省略第 3 章且无哨兵时判为 present，不触发补写", async () => {
  await writeFile(join(root, ".owncoder", "project-information.md"), [
    "# 项目架构文档 v2", "更新日期: 2024-01-01", "- 项目名称：demo", "## 1. 项目概述", "- 演示仓库",
    "## 子项目索引", "- apps | 应用 | apps | 前端 | 修改界面时 | .owncoder/projects/apps/project-information.md",
    "- packages | 库 | packages | 通用能力 | 修改库时 | .owncoder/projects/packages/project-information.md", "",
  ].join("\n"));
  const events: { type: string; message?: string }[] = [];
  const { draft, options } = opts(events);
  const result = await prepareTurnProjectInformation(options, {} as never, true);
  expect(result.status).toBe("present");
  expect(result.pending).toEqual([]);
  expect(draft).not.toHaveBeenCalled();
});
