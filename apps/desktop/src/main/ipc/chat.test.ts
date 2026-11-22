import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerChatHandlers } from "./chat";
import type { IpcContext } from "./types";

const { handlers, sendToRenderer } = vi.hoisted(() => ({
  // 键为 IPC 通道名，值为主进程注册的处理函数。
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  sendToRenderer: vi.fn(),
}));
vi.mock("electron", () => ({ ipcMain: { handle: handlers.set.bind(handlers) } }));
vi.mock("../renderer-send", () => ({ sendToRenderer }));

const cancelled = () => Promise.reject(new DOMException("用户已中止", "AbortError"));
const session = {
  cancelTurn: vi.fn((id?: string) => id === "active"),
  getState: vi.fn(() => ({ activeSessionId: "active", sessionTitle: "测试会话", mode: "agent" })),
  getHistory: vi.fn(() => [{ role: "assistant", content: "部分回复" }]),
  sendMessage: vi.fn(cancelled),
  regenerateLastReply: vi.fn(cancelled),
};

function invoke(channel: string, ...args: unknown[]) {
  return handlers.get(channel)!(undefined, ...args);
}

beforeEach(() => {
  vi.clearAllMocks();
  handlers.clear();
  registerChatHandlers({ session } as unknown as IpcContext);
});

describe("聊天取消 IPC", () => {
  it("透传会话 ID 和真实命中结果", () => {
    expect(invoke("chat:cancel", "idle")).toBe(false);
    expect(invoke("chat:cancel", "active")).toBe(true);
    expect(session.cancelTurn.mock.calls).toEqual([["idle"], ["active"]]);
  });

  it("普通发送和重新生成均返回中止与已有历史，不推送错误事件", async () => {
    for (const result of [invoke("chat:send", "问题", [], "active"), invoke("chat:regenerate", "active")]) {
      expect(await result).toMatchObject({
        ok: false, aborted: true, sessionId: "active", history: [{ content: "部分回复" }],
      });
    }
    expect(sendToRenderer).not.toHaveBeenCalled();
  });
});
