import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { proxyAddress, proxyEntries } from "@owncoder/settings";
import { SettingsStore } from "./settings-store";
import { SecretsStore } from "./secrets-store";
import { registerSettingsHandlers } from "./ipc/settings";

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  ipcMain: { handle: (name: string, fn: (...args: unknown[]) => unknown) => handlers.set(name, fn) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  },
}));

test("代理切换、重载、保存失败与删除保持认证记录隔离", () => {
  const dir = mkdtempSync(join(tmpdir(), "proxy-settings-"));
  try {
    const settingsStore = new SettingsStore(dir);
    settingsStore.reload();
    const secretsStore = new SecretsStore(dir);
    registerSettingsHandlers({ settingsStore, secretsStore, session: { setWorkflow: vi.fn() } } as unknown as Parameters<typeof registerSettingsHandlers>[0]);
    const save = handlers.get("settings:save")!;
    const config = settingsStore.getEffective();
    const legacy = { enabled: false, url: "https://localhost" };
    save(null, { ...config, llmProxy: legacy });
    const [first] = proxyEntries(settingsStore.getEffective().llmProxy);
    const second = { id: randomUUID(), protocol: "socks5" as const, host: "localhost", port: 1080, authId: randomUUID() };
    const credentials = { username: "proxy-user", password: " 代理:@测试 " };
    const proxy = { enabled: true, selectedId: second.id, entries: [first, second], url: proxyAddress(second) };
    const snapshot = save(null, { ...config, llmProxy: proxy }, { [second.authId]: credentials });
    expect(JSON.stringify(snapshot)).not.toContain(credentials.password);
    expect(JSON.stringify(snapshot)).not.toContain(credentials.username);
    const reloaded = new SettingsStore(dir);
    reloaded.reload();
    expect(reloaded.getEffective().llmProxy).toEqual(proxy);
    expect(new SecretsStore(dir).readProxy(second)).toEqual(credentials);
    expect(() => secretsStore.readProxy({ ...second, host: "other.test" })).toThrow();
    const switched = { ...proxy, selectedId: first.id, url: proxyAddress(first) };
    save(null, { ...config, llmProxy: switched });
    expect(settingsStore.getEffective().llmProxy).toEqual(switched);
    const removed = { ...config, llmProxy: { ...switched, entries: [first] } };
    vi.spyOn(settingsStore, "saveEffectiveAsUser").mockImplementationOnce(() => { throw new Error("写入失败"); });
    expect(() => save(null, removed)).toThrow("写入失败");
    expect(secretsStore.readProxy(second)).toEqual(credentials);
    save(null, removed);
    expect(() => secretsStore.readProxy(second)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
