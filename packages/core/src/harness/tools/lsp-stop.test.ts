import { beforeEach, describe, expect, it, vi } from "vitest";

const { createDefaultLspManager } = vi.hoisted(() => ({ createDefaultLspManager: vi.fn() }));

vi.mock("../lsp-client.ts", () => ({ createDefaultLspManager }));
vi.mock("./verify.ts", () => ({ detectProjectTypeForLsp: vi.fn() }));

import { getLspManager, stopLspForWorkspace } from "./lsp";

type FakeManager = { startAll: ReturnType<typeof vi.fn>; stopAll: ReturnType<typeof vi.fn> };

function fakeManager(): FakeManager {
  return { startAll: vi.fn().mockResolvedValue(undefined), stopAll: vi.fn().mockResolvedValue(undefined) };
}

describe("stopLspForWorkspace", () => {
  beforeEach(() => {
    createDefaultLspManager.mockReset();
  });

  it("停止对应工作区的语言服务器并丢弃缓存，下次获取会重新创建", async () => {
    const first = fakeManager();
    const second = fakeManager();
    createDefaultLspManager.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const root = "C:\\Work\\Lsp-Stop\\";
    await stopLspForWorkspace(root);

    await expect(getLspManager(root)).resolves.toBe(first);
    await expect(getLspManager(root)).resolves.toBe(first);
    expect(createDefaultLspManager).toHaveBeenCalledTimes(1);

    await stopLspForWorkspace("c:/work/lsp-stop");

    expect(first.stopAll).toHaveBeenCalledOnce();
    await expect(getLspManager(root)).resolves.toBe(second);
    expect(createDefaultLspManager).toHaveBeenCalledTimes(2);
  });

  it("stopAll 抛错时不向外传播，缓存仍被移除", async () => {
    const manager = fakeManager();
    manager.stopAll.mockRejectedValueOnce(new Error("killed"));
    createDefaultLspManager.mockResolvedValue(manager);
    const root = "C:\\Work\\Lsp-Err";
    await getLspManager(root);

    await expect(stopLspForWorkspace(root)).resolves.toBeUndefined();

    expect(manager.stopAll).toHaveBeenCalledOnce();
    await getLspManager(root);
    expect(createDefaultLspManager).toHaveBeenCalledTimes(2);
  });

  it("未初始化过的工作区是空操作", async () => {
    await expect(stopLspForWorkspace("C:\\Work\\None")).resolves.toBeUndefined();

    expect(createDefaultLspManager).not.toHaveBeenCalled();
  });
});
