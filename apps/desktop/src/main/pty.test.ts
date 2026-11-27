import { afterEach, describe, expect, it, vi } from "vitest";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock("node-pty", () => ({ spawn }));
vi.mock("./renderer-send", () => ({ sendToRenderer: vi.fn() }));
vi.mock("./terminal/powershell", () => ({ createPowerShellIntegration: vi.fn() }));
vi.mock("./terminal/session", () => ({ TerminalCompletionSession: vi.fn() }));

import { createPty, disposeAllPty, disposePtysForWorkspace } from "./pty";
import type { RendererSink } from "./renderer-send";

const sink = { getWindow: () => null, isRendererReady: () => false } as RendererSink;

type FakePty = {
  kill: ReturnType<typeof vi.fn>;
  onData: ReturnType<typeof vi.fn>;
  onExit: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
};

function fakePty(): FakePty {
  return {
    kill: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
  };
}

afterEach(() => {
  disposeAllPty();
  vi.clearAllMocks();
});

describe("disposePtysForWorkspace", () => {
  it("按 Windows 路径规范化终止目标项目 PTY，不影响其他项目", () => {
    const target = fakePty();
    const other = fakePty();
    spawn.mockReturnValueOnce(target).mockReturnValueOnce(other);
    createPty(sink, { cwd: "C:\\Work\\Target\\" });
    createPty(sink, { cwd: "C:\\Work\\Other" });

    disposePtysForWorkspace("c:/work/target");

    expect(target.kill).toHaveBeenCalledOnce();
    expect(other.kill).not.toHaveBeenCalled();
  });

  it("重复关闭没有存活 PTY 的项目不会再次终止进程", () => {
    const target = fakePty();
    spawn.mockReturnValueOnce(target);
    createPty(sink, { cwd: "C:\\Work\\Target" });

    disposePtysForWorkspace("C:\\Work\\Target");
    disposePtysForWorkspace("c:/work/target/");

    expect(target.kill).toHaveBeenCalledOnce();
  });
});
