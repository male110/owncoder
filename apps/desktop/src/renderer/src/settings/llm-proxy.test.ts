import { describe, expect, it } from "vitest";
import { DIRECT, proxyDraft, proxyFormState, proxyList, submitProxy } from "./llm-proxy";

describe("模型设置中的全局代理", () => {
  const saved = { enabled: true, url: "http://127.0.0.1:7890" };

  it("旧配置默认直连，重载后回显已保存值", () => {
    expect(proxyFormState(DIRECT)).toEqual({ value: DIRECT, pending: false });
    expect(proxyFormState(saved, saved)).toEqual({ value: saved, pending: false });
  });

  it.each(["", "http://", "socks5://localhost", "https://user:pass@localhost"]) (
    "不向自动保存提交无效地址 %s", (url) => {
      expect(proxyFormState({ enabled: true, url }).value).toBeUndefined();
    },
  );

  it("启用、切换、关闭均需等待保存回显，失败后仍保持待保存状态", () => {
    expect(proxyFormState(saved).pending).toBe(true);
    const next = { enabled: true, url: "https://proxy.example.com:8443" };
    expect(proxyFormState({ ...next, url: ` ${next.url} ` }, saved))
      .toEqual({ value: next, pending: true });
    expect(proxyFormState(next, next).pending).toBe(false);
    const disabled = { ...next, enabled: false };
    expect(proxyFormState(disabled, next)).toEqual({ value: disabled, pending: true });
    expect(proxyFormState(disabled, disabled).pending).toBe(false);
  });
});

describe("代理列表编辑", () => {
  const form = () => ({ ...proxyDraft(), protocol: "socks5" as const, host: "localhost", port: "1080",
    mode: "replace" as const, username: "example", password: "test@:/" });

  it("新增时隔离凭据，取消编辑不改变配置", () => {
    const input = form();
    const { config, auth } = submitProxy(DIRECT, input);
    expect(config?.url).toBe("socks5://localhost:1080");
    expect(config?.enabled).toBe(false);
    expect(config?.entries?.[0].authId).toBe(auth?.id);
    expect(auth?.input.password).toBe(input.password);
    expect(JSON.stringify(config)).not.toContain(input.password);
    const edit = proxyDraft(config?.entries?.[0]);
    expect(edit.password).toBe("");
    edit.host = "other";
    expect(config?.entries?.[0].host).toBe("localhost");
  });

  it("保留、替换和清除认证，保存失败维持待生效状态", () => {
    const saved = submitProxy(DIRECT, form()).config!;
    const edit = proxyDraft(saved.entries![0]);
    expect(submitProxy(saved, edit).config).toEqual(saved);
    expect(submitProxy(saved, { ...edit, host: "other" }).error).toBe("changed");
    const changed = submitProxy(saved, { ...form(), id: edit.id }).config!;
    expect(changed.entries![0].authId).not.toBe(saved.entries![0].authId);
    expect(proxyFormState(changed, saved).pending).toBe(true);
    expect(proxyFormState(changed, structuredClone(changed)).pending).toBe(false);
    expect(submitProxy(saved, { ...edit, mode: "none" }).config?.entries?.[0].authId).toBeUndefined();
  });

  it("兼容旧地址，支持切换、关闭和删除", () => {
    const config = submitProxy({ enabled: true, url: "https://localhost" }, form()).config!;
    const entries = config.entries!;
    expect(config.url).toBe("https://localhost:443");
    expect(proxyList(entries, entries[1].id, true).url).toBe("socks5://localhost:1080");
    expect(proxyList(entries, entries[1].id, false).entries).toEqual(entries);
    expect(proxyList([], entries[1].id, true)).toEqual({ ...DIRECT, entries: [] });
  });

  it("拒绝非法地址、端口和不完整认证", () => {
    for (const fields of [{ host: "user@localhost" }, { port: "65536" }, { port: "1e3" }, { password: "" }]) {
      expect(submitProxy(DIRECT, { ...form(), ...fields }).config).toBeUndefined();
    }
  });
});
