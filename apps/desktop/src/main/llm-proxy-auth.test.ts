import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer } from "node:net";
import type { AddressInfo, Server, Socket } from "node:net";
import { once } from "node:events";
import { createServer as tlsServer } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatCompletion, chatCompletionStream, fetchLlm, setLlmFetch } from "@owncoder/llm";
import { proxyAddress } from "@owncoder/settings";
import type { ProxyEndpoint } from "@owncoder/settings";
import { expect, it, vi } from "vitest";
import { registerSettingsHandlers } from "./ipc/settings";
import { SettingsStore } from "./settings-store";
import { SecretsStore } from "./secrets-store";
import { createLlmFetch } from "./llm-proxy";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const showSaveDialog = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({
  ipcMain: { handle: (name: string, fn: (...args: unknown[]) => unknown) => handlers.set(name, fn) },
  dialog: { showSaveDialog },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  },
}));

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

const credentials = { username: "proxy-user", password: " 代理:@测试 " };
const user = Buffer.from(credentials.username);
const password = Buffer.from(credentials.password);
const expected = Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password]);

// 每一步均等待完整报文，不假设 TCP 分包边界。
function negotiate(socket: Socket, auth: boolean, ready: (host: string, port: number) => void) {
  let data = Buffer.alloc(0);
  let stage = 0;
  function receive(chunk: Buffer) {
    data = Buffer.concat([data, chunk]);
    if (stage === 0) {
      if (data.length < 2 || data.length < 2 + data[1]) return;
      stage = auth ? 1 : 2;
      socket.write(Buffer.from([5, auth ? 2 : 0]));
    } else if (stage === 1) {
      if (data.length < 3 || data.length < 3 + data[1] || data.length < 3 + data[1] + data[2 + data[1]]) return;
      if (!data.equals(expected)) return socket.end(Buffer.from([1, 1]));
      stage = 2;
      socket.write(Buffer.from([1, 0]));
    } else {
      if (data.length < 5 || data.length < 7 + data[4]) return;
      socket.off("data", receive);
      socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
      ready(data.subarray(5, 5 + data[4]).toString(), data.readUInt16BE(5 + data[4]));
    }
    data = Buffer.alloc(0);
  }
  socket.on("data", receive);
}

it("保存并重载代理，实际协商认证后请求模型，切换与导出不泄露凭据", async () => {
  const dir = mkdtempSync(join(tmpdir(), "llm-proxy-auth-"));
  const sockets = new Set<Socket>();
  const routes: string[] = [];
  const leaked: string[] = [];
  let finishStream: (() => void) | undefined;
  const model = (route: string) => httpServer((req, res) => {
    if (req.url === "/stream") {
      finishStream = () => res.end("结束");
      res.write("开始");
      return;
    }
    if (req.url === "/wait") return;
    routes.push(route);
    if (req.headers["proxy-authorization"]) leaked.push(route);
    if (req.method === "GET") return res.end('{"data":[{"id":"local"}]}');
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (JSON.parse(body).stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n');
      } else res.end('{"choices":[{"message":{"role":"assistant","content":"你好"}}]}');
    });
  });
  const socksModel = model("socks5");
  const httpModel = model("http");
  const destinations: string[] = [];
  const names: string[] = [];
  const tlsTarget = tlsServer({
    SNICallback(name, cb) {
      names.push(name);
      cb(new Error("测试目标拒绝握手"));
    },
  });
  let auth = true;
  const socks = createServer(socket => negotiate(socket, auth, (host, port) => {
    destinations.push(`${host}:${port}`);
    if (port === 443) tlsTarget.emit("connection", socket);
    else socksModel.emit("connection", socket);
  }));
  const basic = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`;
  const http = httpServer().on("connect", (req, socket) => {
    if (req.headers["proxy-authorization"] !== basic) return socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    httpModel.emit("connection", socket);
  });
  for (const server of [socks, http]) server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  try {
    const endpoint = (protocol: ProxyEndpoint["protocol"], port: number): ProxyEndpoint => ({
      id: randomUUID(), protocol, host: "127.0.0.1", port, authId: randomUUID(),
    });
    let first = endpoint("socks5", await listen(socks));
    let second = endpoint("http", await listen(http));
    let store = new SettingsStore(dir);
    store.reload();
    const register = () => {
      const secrets = new SecretsStore(dir);
      registerSettingsHandlers({ settingsStore: store, secretsStore: secrets, session: { setWorkflow: vi.fn() } } as unknown as Parameters<typeof registerSettingsHandlers>[0]);
      setLlmFetch(createLlmFetch(() => store.getEffective().llmProxy, entry => secrets.readProxy(entry)));
    };
    register();
    const save = (entry: ProxyEndpoint, inputs = {}) => {
      const llmProxy = { enabled: true, entries: [first, second], selectedId: entry.id, url: proxyAddress(entry) };
      const snapshot = handlers.get("settings:save")!(null, { ...store.getEffective(), llmProxy }, inputs);
      expect(JSON.stringify(snapshot)).not.toMatch(/proxy-user|代理:@测试/);
    };
    save(first, { [first.authId!]: credentials, [second.authId!]: credentials });
    store = new SettingsStore(dir);
    store.reload();
    register();
    const ref = { baseUrl: "http://model.invalid/v1", model: "local", apiKey: "test" };
    const messages = [{ role: "user" as const, content: "你好" }];
    const list = () => handlers.get("models:fetchList")!({}, ref.baseUrl);
    for (const entry of [first, second]) {
      if (entry === second) save(second);
      await chatCompletion(ref, messages);
      const onDelta = vi.fn();
      await chatCompletionStream(ref, messages, { onDelta });
      expect(onDelta).toHaveBeenCalled();
      expect(await list()).toMatchObject({ ok: true, models: [{ id: "local" }] });
    }
    expect(routes).toEqual(["socks5", "socks5", "socks5", "http", "http", "http"]);
    expect(destinations).toContain("model.invalid:80");
    const wrong = { ...credentials, password: "wrong-test-value" };
    second = { ...second, authId: randomUUID() };
    save(second, { [second.authId!]: wrong });
    expect(await list()).toMatchObject({ ok: false, error: expect.stringContaining("认证") });
    first = { ...first, authId: randomUUID() };
    save(first, { [first.authId!]: wrong });
    expect(await list()).toMatchObject({ ok: false, error: expect.stringContaining("认证") });
    expect(routes).toHaveLength(6);
    first = { ...first, authId: randomUUID() };
    save(first, { [first.authId!]: credentials });
    expect(await list()).toMatchObject({ ok: true });
    auth = false;
    first = { ...first, authId: undefined };
    save(first);
    expect(await list()).toMatchObject({ ok: true });
    await expect(fetchLlm("https://model.invalid/", {})).rejects.toThrow("代理");
    expect(names).toEqual(["model.invalid"]);
    await expect(fetchLlm("http://model.invalid/wait", { signal: AbortSignal.timeout(80) })).rejects.toMatchObject({ name: "TimeoutError" });
    const stream = await fetchLlm("http://model.invalid/stream", {});
    second = { ...second, authId: randomUUID() };
    save(second, { [second.authId!]: credentials });
    expect(await list()).toMatchObject({ ok: true });
    finishStream!();
    expect(await stream.text()).toBe("开始结束");
    expect(leaked).toEqual([]);
    const filePath = join(dir, "export.json");
    showSaveDialog.mockResolvedValue({ canceled: false, filePath });
    await handlers.get("settings:exportModels")!();
    expect(readFileSync(filePath, "utf8")).not.toMatch(/llmProxy|proxy-user|代理:@测试|wrong-test-value/);
  } finally {
    setLlmFetch(undefined);
    for (const socket of sockets) socket.destroy();
    socks.close();
    http.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
