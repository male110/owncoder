import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionOrchestrator } from "./index";

type Closeable = { close: ReturnType<typeof vi.fn> };

type OrchestratorInternals = {
  state: { workspace: { root: string } | null; activeSessionId: string | null; sessionTitle: string | null };
  runtimes: Map<string, { workspaceRoot: string; index: Closeable | null; abort: AbortController | null }>;
  sessionRoots: Map<string, string>;
  index: Closeable;
  fileWatcher: Closeable;
};

function setup(): OrchestratorInternals {
  const orchestrator = new SessionOrchestrator() as unknown as OrchestratorInternals;
  orchestrator.state.workspace = { root: "C:\\Work\\Target\\" };
  orchestrator.state.activeSessionId = "target";
  orchestrator.state.sessionTitle = "Target";
  orchestrator.index = { close: vi.fn() };
  orchestrator.fileWatcher = { close: vi.fn() };
  return orchestrator;
}

describe("SessionOrchestrator.closeWorkspace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("关闭匹配项目的 watcher 和索引，并只移除该项目的运行时", async () => {
    const orchestrator = setup();
    const targetIndex = { close: vi.fn() };
    const otherIndex = { close: vi.fn() };
    orchestrator.runtimes.set("target", { workspaceRoot: "c:/work/target", index: targetIndex, abort: null });
    orchestrator.runtimes.set("other", { workspaceRoot: "C:\\Work\\Other", index: otherIndex, abort: null });
    orchestrator.sessionRoots.set("target", "C:\\Work\\Target");
    orchestrator.sessionRoots.set("other", "C:\\Work\\Other");

    await (orchestrator as unknown as SessionOrchestrator).closeWorkspace("C:/WORK/TARGET");

    expect(targetIndex.close).toHaveBeenCalledOnce();
    expect(orchestrator.fileWatcher.close).toHaveBeenCalledOnce();
    expect(orchestrator.index.close).toHaveBeenCalledOnce();
    expect(orchestrator.runtimes.has("target")).toBe(false);
    expect(orchestrator.sessionRoots.has("target")).toBe(false);
    expect(otherIndex.close).not.toHaveBeenCalled();
    expect(orchestrator.runtimes.has("other")).toBe(true);
    expect(orchestrator.sessionRoots.has("other")).toBe(true);
  });

  it("重复关闭已移除项目是幂等的", async () => {
    const orchestrator = setup();
    const projectIndex = { close: vi.fn() };
    orchestrator.runtimes.set("target", { workspaceRoot: "C:\\Work\\Target", index: projectIndex, abort: null });

    await (orchestrator as unknown as SessionOrchestrator).closeWorkspace("C:\\Work\\Target");
    await (orchestrator as unknown as SessionOrchestrator).closeWorkspace("c:/work/target/");

    expect(projectIndex.close).toHaveBeenCalledOnce();
    expect(orchestrator.fileWatcher.close).toHaveBeenCalledOnce();
    expect(orchestrator.index.close).toHaveBeenCalledOnce();
  });
});
