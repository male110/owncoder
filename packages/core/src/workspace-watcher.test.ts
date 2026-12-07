import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceFileWatcher } from "./workspace-watcher";

const DEBOUNCE_WAIT_MS = 600;

describe("WorkspaceFileWatcher.close", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "owncoder-watcher-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("start 会先关闭上一次的监听，避免同时持有两个项目目录的句柄", () => {
    const watcher = new WorkspaceFileWatcher();
    const hooks = { invalidate: vi.fn(), invalidateDir: vi.fn() };
    const closeSpy = vi.spyOn(watcher, "close");

    watcher.start(makeRoot(), hooks);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    watcher.start(makeRoot(), hooks);
    expect(closeSpy).toHaveBeenCalledTimes(2);

    watcher.close();
  });

  it("close 后不再响应旧工作区的文件变更，且目录可被删除", async () => {
    const root = makeRoot();
    const watcher = new WorkspaceFileWatcher();
    const hooks = { invalidate: vi.fn(), invalidateDir: vi.fn() };
    watcher.start(root, hooks);

    writeFileSync(join(root, "a.txt"), "a");
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_WAIT_MS));
    expect(hooks.invalidate).toHaveBeenCalled();

    watcher.close();
    hooks.invalidate.mockClear();
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "b.txt"), "b");
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_WAIT_MS));
    expect(hooks.invalidate).not.toHaveBeenCalled();
    expect(hooks.invalidateDir).not.toHaveBeenCalled();

    expect(() => rmSync(root, { recursive: true })).not.toThrow();
  });

  it("close 会取消尚未触发的防抖回调", async () => {
    const root = makeRoot();
    const watcher = new WorkspaceFileWatcher();
    const hooks = { invalidate: vi.fn(), invalidateDir: vi.fn() };
    watcher.start(root, hooks);

    writeFileSync(join(root, "pending.txt"), "x");
    watcher.close();
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_WAIT_MS));

    expect(hooks.invalidate).not.toHaveBeenCalled();
    expect(hooks.invalidateDir).not.toHaveBeenCalled();
  });
});
