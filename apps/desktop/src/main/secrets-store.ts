import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { rmSync } from "node:fs";
import { safeStorage } from "electron";
import { proxyAddress, ProxyCredentialsSchema } from "@owncoder/settings";
import type { ProxyCredentials, ProxyEndpoint } from "@owncoder/settings";

export interface SecretsState {
  llmApiKey: string | null;
}

const EMPTY: SecretsState = { llmApiKey: null };

/** User LLM credentials (userData/owncoder/secrets.json). Not synced to project. */
export class SecretsStore {
  private file: string;

  constructor(userDataDir: string) {
    const dir = join(userDataDir, "owncoder");
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "secrets.json");
  }

  private proxyFile(id: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("代理认证标识无效");
    return join(dirname(this.file), `proxy-${id}.bin`);
  }

  readProxy(entry: ProxyEndpoint): ProxyCredentials {
    try {
      const data = readFileSync(this.proxyFile(entry.authId!));
      const record = JSON.parse(safeStorage.decryptString(data));
      if (record.id === entry.id && record.address === proxyAddress(entry)) {
        return ProxyCredentialsSchema.parse(record.credentials);
      }
    } catch {
      // 不透传底层文件路径、解密或校验错误。
    }
    throw new Error("无法读取代理认证信息，请重新设置");
  }

  // 每次修改都使用新的认证标识，配置保存失败时旧引用仍然可用。
  saveProxy(entry: ProxyEndpoint, input: ProxyCredentials): void {
    const credentials = ProxyCredentialsSchema.safeParse(input);
    if (!credentials.success || (entry.protocol !== "socks5" && credentials.data.username.includes(":"))) {
      throw new Error("代理用户名或密码格式无效");
    }
    if (!safeStorage.isEncryptionAvailable() ||
        (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")) {
      throw new Error("系统安全存储不可用，无法保存代理认证信息");
    }
    const file = this.proxyFile(entry.authId!);
    const record = { id: entry.id, address: proxyAddress(entry), credentials: credentials.data };
    const encrypted = safeStorage.encryptString(JSON.stringify(record));
    if (existsSync(file)) {
      // 防抖保存重试时只允许复用完全一致的记录。
      const previous = this.readProxy(entry);
      if (previous.username !== credentials.data.username || previous.password !== credentials.data.password) {
        throw new Error("代理认证标识已使用");
      }
      return;
    }
    writeFileSync(file, encrypted, { flag: "wx", mode: 0o600 });
  }

  removeProxy(authId: string): void {
    rmSync(this.proxyFile(authId), { force: true });
  }

  load(): SecretsState {
    if (!existsSync(this.file)) return { ...EMPTY };
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<SecretsState>;
      const key = typeof raw.llmApiKey === "string" ? raw.llmApiKey.trim() : "";
      return { llmApiKey: key || null };
    } catch {
      return { ...EMPTY };
    }
  }

  save(partial: Partial<SecretsState>): SecretsState {
    const prev = this.load();
    const next: SecretsState = {
      llmApiKey:
        partial.llmApiKey === undefined
          ? prev.llmApiKey
          : partial.llmApiKey?.trim()
            ? partial.llmApiKey.trim()
            : null,
    };
    writeFileSync(this.file, JSON.stringify(next, null, 2) + "\n", "utf8");
    return next;
  }
}
