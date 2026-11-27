import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ utilityProcess: { fork: vi.fn() } }));

import { IndexHost } from "./index-host";

type HostInternals = {
  child: { postMessage: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn> } | null;
  currentRoot: string | null;
};

describe("IndexHost.stopForWorkspace", () => {
  it("按 Windows 路径规范化终止目标索引 worker，不影响其他项目", () => {
    const host = new IndexHost();
    const internals = host as unknown as HostInternals;
    const child = { postMessage: vi.fn(), kill: vi.fn() };
    internals.child = child;
    internals.currentRoot = "C:\\Work\\Target\\";

    host.stopForWorkspace("c:/work/target");

    expect(child.postMessage).toHaveBeenCalledWith({ type: "stop" });
    expect(child.kill).toHaveBeenCalledOnce();
    expect(internals.child).toBeNull();
    expect(internals.currentRoot).toBeNull();
  });

  it("保留其他项目的索引 worker", () => {
    const host = new IndexHost();
    const internals = host as unknown as HostInternals;
    const child = { postMessage: vi.fn(), kill: vi.fn() };
    internals.child = child;
    internals.currentRoot = "C:\\Work\\Other";

    host.stopForWorkspace("C:\\Work\\Target");

    expect(child.kill).not.toHaveBeenCalled();
    expect(internals.child).toBe(child);
    expect(internals.currentRoot).toBe("C:\\Work\\Other");
  });
});
