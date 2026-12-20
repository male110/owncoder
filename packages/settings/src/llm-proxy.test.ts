import { expect, test } from "vitest";
import {
  BUILTIN_WORKFLOW, LlmProxySchema, ModelSettingsOverlaySchema,
  mergeWorkflow, splitConfigForPersistence,
} from "./index.ts";

test("旧版模型配置默认直连", () => {
  const model = ModelSettingsOverlaySchema.parse({ version: 2 });
  expect(mergeWorkflow(BUILTIN_WORKFLOW, null, model).llmProxy?.enabled).toBeFalsy();
});

test.each(["", "http://", "socks5://localhost", "http://user:pass@localhost", "https://localhost/path"])("拒绝无效代理 %s", (url) => {
  expect(LlmProxySchema.safeParse({ enabled: true, url }).success).toBe(false);
});

test.each([
  { enabled: false, url: "" },
  { enabled: false, url: "http://localhost:7890" },
  { enabled: true, url: "https://localhost:443" },
  { enabled: true, url: "http://127.0.0.1:7890" },
])("模型代理仅通过模型配置保存、重载：%j", (llmProxy) => {
  const { workflow, model } = splitConfigForPersistence({ ...BUILTIN_WORKFLOW, llmProxy });
  expect(workflow).not.toHaveProperty("llmProxy");
  const restored = ModelSettingsOverlaySchema.parse(JSON.parse(JSON.stringify(model)));
  expect(mergeWorkflow(BUILTIN_WORKFLOW, workflow, restored).llmProxy).toEqual(llmProxy);
});

import { test as proxyTest, expect as check } from "vitest";
import { proxyEntries, ProxyEndpointSchema, ProxyCredentialsSchema, LlmProxySchema as proxySchema } from "./index";

proxyTest("旧代理保留关闭状态、IPv6 和默认端口", () => {
  check(proxyEntries()).toEqual([]);
  check(proxyEntries({ enabled: false, url: "" })).toEqual([]);
  check(proxyEntries({ enabled: false, url: "https://[::1]" })[0]).toMatchObject({ host: "[::1]", port: 443 });
  check(proxyEntries({ enabled: true, url: "http://localhost" })[0].port).toBe(80);
});

proxyTest("代理列表校验选中项、主机、端口和凭据边界", () => {
  const [entry] = proxyEntries({ enabled: true, url: "socks5://localhost:1080" });
  const config = { enabled: true, url: "socks5://localhost:1080", selectedId: entry.id, entries: [entry] };
  check(proxySchema.parse(config)).toEqual(config);
  check(proxySchema.safeParse({ ...config, entries: [entry, entry] }).success).toBe(false);
  check(proxySchema.safeParse({ ...config, selectedId: undefined }).success).toBe(false);
  for (const host of ["", "a:b@host", "host/path", "host?query", "host#fragment", "host:123", "host "]) {
    check(ProxyEndpointSchema.safeParse({ ...entry, host }).success).toBe(false);
  }
  for (const port of [0, 1.5, 65536]) check(ProxyEndpointSchema.safeParse({ ...entry, port }).success).toBe(false);
  check(ProxyEndpointSchema.safeParse({ ...entry, password: "test" }).success).toBe(false);
  check(ProxyCredentialsSchema.safeParse({ username: "u", password: "文".repeat(86) }).success).toBe(false);
});
