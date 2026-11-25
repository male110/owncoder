/**
 * 共享读取缓存端到端（方案 B）：子代理 read_file 写入 → 父循环同区间命中
 * 并回放带标记 → 文件修改后指纹失效重读 → 写后 invalidatePath 使缓存失效。
 *
 * 用真实的 runExploreSubagent（mock runAgentLoop）验证接线：父循环的
 * EvidenceStore 必须透传进子循环（runAgentLoop 收到同一个实例）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IndexClient } from "@owncoder/index";

vi.mock("./loop.ts", () => ({
  runAgentLoop: vi.fn(),
}));
vi.mock("../git.ts", () => ({ isGitRepo: vi.fn(async () => false) }));

import { runAgentLoop } from "./loop.ts";
import { runExploreSubagent } from "./subagent/run-subagent.ts";
import { EvidenceStore } from "./evidence-store.ts";
import { toolRead } from "./tools/read-file.ts";
import type { ToolContext } from "./tools/types.ts";

const mockedRunAgentLoop = vi.mocked(runAgentLoop);

let workspaceRoot: string;

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), "owncoder-shared-read-"));
  vi.clearAllMocks();
  mockedRunAgentLoop.mockResolvedValue({ assistantText: "## Final Report\n\nok" } as never);
});

afterEach(async () => {
  await rm(workspaceRoot, { recursive: true, force: true });
});

function parentCtx(store: EvidenceStore): ToolContext {
  return {
    workspaceRoot,
    mode: "agent",
    workflow: {} as never,
    index: {} as never,
    readSet: new Set(),
    maxOutputChars: 100_000,
    bashMaxChars: 10_000,
    evidenceStore: store,
  };
}

describe("共享读取缓存端到端（子代理 → 父循环）", () => {
  it("① 父循环的 EvidenceStore 透传进子循环；未提供时子循环自建（不报错）", async () => {
    const store = new EvidenceStore();
    await runExploreSubagent(
      { agentType: "Explore", task: "t" },
      {
        workspaceRoot, sessionId: "s", workflow: {} as never, mode: "agent",
        index: { ftsSearch: async () => [] } as unknown as IndexClient,
        evidenceStore: store,
      },
    );
    expect(mockedRunAgentLoop.mock.calls[0]![0].evidenceStore).toBe(store);

    mockedRunAgentLoop.mockClear();
    await runExploreSubagent(
      { agentType: "Explore", task: "t" },
      {
        workspaceRoot, sessionId: "s", workflow: {} as never, mode: "agent",
        index: { ftsSearch: async () => [] } as unknown as IndexClient,
      },
    );
    expect(mockedRunAgentLoop.mock.calls[0]![0].evidenceStore).toBeUndefined();
  });

  it("② 子代理读过的区间 → 父循环同区间命中并回放带标记；③ 文件修改后失效重读", async () => {
    const store = new EvidenceStore();
    const path = "target.ts";
    await writeFile(join(workspaceRoot, path), "a1\na2\na3\na4\n");
    const subCtx: ToolContext = { ...parentCtx(store), subagentOrigin: true };
    await toolRead(subCtx, path, 2, 2);

    const hit = await toolRead(parentCtx(store), path, 2, 2);
    expect(hit.output).toContain("[replayed from Explore subagent read at target.ts:L2-3;");
    expect(hit.output).toContain("a2");
    expect(hit.output).not.toContain("a4");

    await appendFile(join(workspaceRoot, path), "a5\n");
    const fresh = await toolRead(parentCtx(store), path, 2, 2);
    expect(fresh.output).toContain("a2");
    expect(fresh.output).not.toContain("replayed from Explore subagent");
    expect(fresh.output).not.toContain("Wasted call");
  });

  it("④ 写后 invalidatePath 使子代理留下的缓存失效（写后重读走磁盘）", async () => {
    const store = new EvidenceStore();
    const path = "w.ts";
    await writeFile(join(workspaceRoot, path), "v1\n");
    await toolRead({ ...parentCtx(store), subagentOrigin: true }, path);
    store.invalidatePath("w.ts");
    const reread = await toolRead(parentCtx(store), path);
    expect(reread.output).toContain("v1");
    expect(reread.output).not.toContain("replayed from Explore subagent");
    expect(reread.output).not.toContain("Wasted call");
  });

  it("dispatch 侧 evidence 块：report 无 read_file 引用时不输出块", async () => {
    const { extractReadEvidence, renderEvidenceBlock } = await import("./subagent/report-evidence.ts");
    expect(renderEvidenceBlock(extractReadEvidence([], "report"))).toBe("");
  });
});
