import assert from "node:assert/strict";
import { test } from "vitest";
import { McpManager } from "./client.ts";

const server = String.raw`
let buffer = "";
let waiting;
let other;
function reply(id, result) {
  const body = JSON.stringify({ jsonrpc: "2.0", id, result });
  process.stdout.write("Content-Length: " + body.length + "\r\n\r\n" + body);
}
function result(text) { return { content: [{ type: "text", text }] }; }
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (true) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const length = Number(buffer.slice("Content-Length: ".length, headerEnd));
    const end = headerEnd + 4 + length;
    if (buffer.length < end) return;
    const msg = JSON.parse(buffer.slice(headerEnd + 4, end));
    buffer = buffer.slice(end);
    if (msg.method === "initialize") reply(msg.id, {});
    if (msg.method === "tools/list") reply(msg.id, { tools: [] });
    if (msg.method === "tools/call") {
      switch (msg.params.name) {
        case "wait": waiting = msg.id; break;
        case "other": other = msg.id; break;
        case "probe": reply(msg.id, result(String(waiting))); break;
        default: reply(msg.id, result("still ready"));
      }
    }
    if (msg.method === "notifications/cancelled") {
      reply(waiting, result("late result"));
      reply(other, result(JSON.stringify({ waiting, cancelled: msg.params.requestId })));
    }
  }
});
`;

test("取消仅通知原 MCP 请求，忽略迟到响应且不影响并行请求", async () => {
  const manager = new McpManager();
  const controller = new AbortController();
  const reason = new Error("停止等待");
  try {
    await manager.sync([{ id: "test", command: process.execPath, args: ["-e", server] }]);
    const waiting = manager.call("mcp__test__wait", {}, controller.signal);
    const rejected = assert.rejects(waiting, (error) => error === reason);
    const other = manager.call("mcp__test__other", {});
    const requestId = Number(await manager.call("mcp__test__probe", {}));
    assert.ok(requestId > 0);

    controller.abort(reason);
    controller.abort();
    await rejected;
    assert.deepEqual(JSON.parse(await other), { waiting: requestId, cancelled: requestId });
    assert.equal(await manager.call("mcp__test__ready", {}), "still ready");
  } finally {
    await manager.stopAll();
  }
});
