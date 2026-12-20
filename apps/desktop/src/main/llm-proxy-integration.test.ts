import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { chatCompletion, chatCompletionStream, fetchLlm, setLlmFetch } from "@owncoder/llm";
import { registerSettingsHandlers } from "./ipc/settings";
import { createLlmFetch } from "./llm-proxy";
import { SettingsStore } from "./settings-store";

const handlers = vi.hoisted(() => new Map<string, (event: unknown, url: string) => Promise<unknown>>());
vi.mock("electron", () => ({
  dialog: {},
  ipcMain: { handle: (name: string, fn: Parameters<typeof handlers.set>[1]) => handlers.set(name, fn) }
}));

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("未获取到监听端口");
  return `http://127.0.0.1:${address.port}`;
}

test("重载模型配置后，对话、流式响应和列表使用当前代理", async () => {
  const dir = mkdtempSync(join(tmpdir(), "model-proxy-"));
  const routes: string[] = [];
  const model = (route: string) => createServer((req, res) => {
    routes.push(route);
    if (req.url === "/wait") return;
    if (req.method === "GET") {
      res.end(JSON.stringify({ data: [{ id: "local" }] }));
      return;
    }
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (JSON.parse(body).stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n');
      } else {
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "你好" } }] }));
      }
    });
  });
  // 隧道终点直接交给本地模型服务，按实际接收请求的服务区分路由。
  const proxy = (route: string) => {
    const target = model(route);
    return createServer().on("connect", (_req, socket) => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      target.emit("connection", socket);
    });
  };
  const direct = model("直连");
  const first = proxy("代理一");
  const second = proxy("代理二");
  let store = new SettingsStore(dir);
  const save = (url: string, enabled = true) => store.saveEffectiveAsUser({
    ...store.getEffective(), llmProxy: { url, enabled }
  });
  try {
    const base = await listen(direct);
    const url = await listen(first);
    const next = await listen(second);
    const ref = { baseUrl: `${base}/v1`, model: "local", apiKey: "test" };
    const messages = [{ role: "user" as const, content: "你好" }];
    setLlmFetch(createLlmFetch(() => store.getEffective().llmProxy));
    await chatCompletion(ref, messages);
    save(url);
    store = new SettingsStore(dir);
    store.reload();
    expect(store.getEffective().llmProxy).toMatchObject({ enabled: true, url });
    registerSettingsHandlers({ settingsStore: store } as Parameters<typeof registerSettingsHandlers>[0]);
    const list = () => handlers.get("models:fetchList")!({}, ref.baseUrl);
    await chatCompletion(ref, messages);
    const onDelta = vi.fn();
    await chatCompletionStream(ref, messages, { onDelta });
    expect(onDelta).toHaveBeenCalled();
    expect(await list()).toMatchObject({ ok: true, models: [{ id: "local" }] });
    save(next);
    expect(await list()).toMatchObject({ ok: true });
    await (await fetch(base)).text();
    expect(routes).toEqual(["直连", "代理一", "代理一", "代理一", "代理二", "直连"]);
    const signal = AbortSignal.timeout(100);
    await expect(fetchLlm(`${base}/wait`, { signal })).rejects.toMatchObject({ name: "TimeoutError" });
    const controller = new AbortController();
    const pending = fetchLlm(`${base}/wait`, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(() => save("https://proxy-user:mock-password@127.0.0.1:1")).toThrow();
    save("https://127.0.0.1:1");
    const count = routes.length;
    const failure = await list();
    expect(failure).toMatchObject({ ok: false });
    expect(JSON.stringify(failure)).not.toMatch(/proxy-user|mock-password/);
    expect(routes).toHaveLength(count);
    save(next, false);
    await chatCompletion(ref, messages);
    expect(routes.at(-1)).toBe("直连");
  } finally {
    setLlmFetch(undefined);
    for (const server of [direct, first, second]) {
      server.closeAllConnections();
      server.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
