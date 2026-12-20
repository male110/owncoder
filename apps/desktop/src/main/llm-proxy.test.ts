import { createServer } from "node:http";
import type { Server } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { expect, test } from "vitest";
import { fetchLlm, setLlmFetch } from "@owncoder/llm";
import { createLlmFetch } from "./llm-proxy";

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("测试监听失败");
  return address.port;
}

test("模型请求动态切换代理，失败不回退，其他请求始终直连", async () => {
  let requests = 0;
  const model = createServer((_req, res) => {
    requests++;
    res.write("data: hello\n\n");
    setImmediate(() => res.end("data: [DONE]\n\n"));
  });
  const port = await listen(model);
  const url = `http://127.0.0.1:${port}`;
  const tunnels: number[] = [];
  const proxies = [0, 1].map((id) => createServer().on("connect", (_req, client, head) => {
    tunnels.push(id);
    const upstream = connect(port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    client.on("close", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  }));
  let config: { enabled: boolean; url: string } | undefined;
  setLlmFetch(createLlmFetch(() => config));
  const request = async () => (await fetchLlm(url, { signal: AbortSignal.timeout(2500) })).text();
  try {
    await request();
    expect(tunnels).toEqual([]);
    for (const proxy of proxies) {
      config = { enabled: true, url: `http://127.0.0.1:${await listen(proxy)}` };
      expect(await request()).toBe("data: hello\n\ndata: [DONE]\n\n");
    }
    await (await fetch(url)).text();
    expect(tunnels).toEqual([0, 1]);
    config = { enabled: true, url: "http://127.0.0.1:1" };
    await expect(request()).rejects.toThrow("通过代理请求模型失败");
    expect(requests).toBe(4);
    config.enabled = false;
    await request();
    expect(requests).toBe(5);
  } finally {
    setLlmFetch(undefined);
    model.closeAllConnections();
    model.close();
    for (const proxy of proxies) proxy.close();
  }
});
