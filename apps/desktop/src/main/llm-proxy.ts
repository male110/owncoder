import { isIP } from "node:net";
import { connect as connectTls } from "node:tls";
import { proxyAddress, proxyEntries } from "@owncoder/settings";
import type { ProxyCredentials, ProxyEndpoint, SystemWorkflowConfig } from "@owncoder/settings";
import { SocksClient } from "socks";
import { Agent, ProxyAgent } from "undici";
import type { Dispatcher } from "undici";

type CredentialReader = (entry: ProxyEndpoint) => ProxyCredentials;
type ActiveAgent = { key: string; agent: Dispatcher };

function createSocksAgent(entry: ProxyEndpoint, credentials?: ProxyCredentials): Agent {
  return new Agent({
    connect(options, done) {
      const host = options.hostname.replace(/^\[|\]$/g, "");
      const secure = options.protocol === "https:";
      void SocksClient.createConnection({
        proxy: {
          host: entry.host.replace(/^\[|\]$/g, ""),
          port: entry.port,
          type: 5,
          userId: credentials?.username,
          password: credentials?.password,
        },
        command: "connect",
        destination: { host, port: Number(options.port) || (secure ? 443 : 80) },
        timeout: 10_000,
      }).then(({ socket }) => {
        if (!secure) return done(null, socket);
        // 隧道的对端才是模型服务，证书校验必须使用目标主机名。
        const tls = connectTls({ socket, host, servername: isIP(host) ? undefined : host });
        const fail = (error: Error) => {
          tls.destroy();
          done(error, null);
        };
        tls.once("error", fail);
        tls.setTimeout(10_000, () => tls.destroy(new Error("模型 TLS 握手超时")));
        tls.once("secureConnect", () => {
          tls.setTimeout(0);
          tls.removeListener("error", fail);
          done(null, tls);
        });
      }).catch((error: Error) => done(error, null));
    },
  });
}

function createProxyAgent(entry: ProxyEndpoint, credentials?: ProxyCredentials): Dispatcher {
  if (entry.protocol === "socks5") return createSocksAgent(entry, credentials);
  const token = credentials
    ? `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`
    : undefined;
  return new ProxyAgent({ uri: proxyAddress(entry), token });
}

export function createLlmFetch(
  read: () => SystemWorkflowConfig["llmProxy"],
  readCredentials?: CredentialReader,
) {
  let active: ActiveAgent | undefined;
  return async (url: string, init: RequestInit): Promise<Response> => {
    const config = read();
    const entries = config?.enabled ? proxyEntries(config) : [];
    const entry = entries.find((item) => item.id === config?.selectedId) ?? (config?.entries ? undefined : entries[0]);
    // 每次更换凭据都分配新的 authId，连接池键不需要包含密码。
    const key = entry ? `${proxyAddress(entry)}|${entry.authId ?? ""}` : "direct";
    if (active && active.key !== key) {
      void active.agent.close().catch(() => console.warn("旧模型代理连接关闭失败"));
      active = undefined;
    }
    if (!config?.enabled) return fetch(url, init);
    if (!entry) throw new Error("请先选择有效的模型代理");
    try {
      if (!active) {
        const credentials = entry.authId ? readCredentials?.(entry) : undefined;
        if (entry.authId && !credentials) throw new Error("代理认证信息不可用");
        active = { key, agent: createProxyAgent(entry, credentials) };
      }
      return await fetch(url, { ...init, dispatcher: active.agent } as RequestInit & { dispatcher: Dispatcher });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      const cause = error instanceof Error ? error.cause : undefined;
      // 部分 Node 版本只把 CONNECT 的非 200 响应报告为取消，无法断定是 407。
      if (entry.protocol !== "socks5" && cause instanceof Error && cause.message === "Request was cancelled.") {
        throw new Error("代理隧道未建立，请检查代理认证和目标访问权限");
      }
      if (/407|authenticat|代理认证/i.test(`${error} ${cause}`)) {
        throw new Error("代理认证失败，请检查用户名和密码");
      }
      throw new Error("通过代理请求模型失败，请检查代理地址、代理服务和模型端点是否可用");
    }
  };
}
