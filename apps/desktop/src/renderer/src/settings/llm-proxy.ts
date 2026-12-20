import { createContext } from "react";
import { LlmProxySchema, proxyAddress, proxyEntries, ProxyCredentialsSchema, ProxyEndpointSchema } from "@owncoder/settings";
import type { ProxyEndpoint } from "@owncoder/settings";
import type { SystemWorkflowConfig } from "@owncoder/settings";

export type ProxySettings = NonNullable<SystemWorkflowConfig["llmProxy"]>;
export const DIRECT: ProxySettings = { enabled: false, url: "" };
export const ModelListBlocked = createContext(false);

export function proxyFormState(input: ProxySettings, saved: ProxySettings = DIRECT) {
  const result = LlmProxySchema.safeParse(input);
  const value = result.success ? result.data : undefined;
  return {
    value,
    pending: !!value && (value.enabled !== saved.enabled || value.url !== saved.url ||
      value.selectedId !== saved.selectedId || JSON.stringify(value.entries) !== JSON.stringify(saved.entries)),
  };
}

export function proxyDraft(entry?: ProxyEndpoint) {
  return {
    id: entry?.id ?? crypto.randomUUID(),
    protocol: entry?.protocol ?? "http",
    host: entry?.host ?? "",
    port: entry ? String(entry.port) : "",
    mode: entry?.authId ? "keep" as const : "none" as "none" | "replace",
    username: "",
    password: "",
  };
}

export function proxyList(entries: ProxyEndpoint[], selectedId: string | undefined, enabled: boolean): ProxySettings {
  const selected = entries.find((entry) => entry.id === selectedId) ?? entries[0];
  if (!selected) return { ...DIRECT, entries: [] };
  return { enabled, entries, selectedId: selected.id, url: proxyAddress(selected) };
}

export function submitProxy(config: ProxySettings, draft: ReturnType<typeof proxyDraft>) {
  const entries = proxyEntries(config);
  const original = entries.find((entry) => entry.id === draft.id);
  const parsed = ProxyEndpointSchema.safeParse({
    id: draft.id, protocol: draft.protocol, host: draft.host.trim(),
    port: /^\d+$/.test(draft.port) ? Number(draft.port) : 0,
  });
  if (!parsed.success) return { error: "address" } as const;
  const entry = parsed.data;
  let auth;
  if (draft.mode === "keep") {
    if (!original?.authId || proxyAddress(original) !== proxyAddress(entry)) {
      return { error: "changed" } as const;
    }
    entry.authId = original.authId;
  } else if (draft.mode === "replace") {
    const input = ProxyCredentialsSchema.safeParse({ username: draft.username, password: draft.password });
    if (!input.success || (entry.protocol !== "socks5" && draft.username.includes(":"))) {
      return { error: "credentials" } as const;
    }
    entry.authId = crypto.randomUUID();
    auth = { id: entry.authId, input: input.data };
  }
  const next = original ? entries.map((item) => item.id === entry.id ? entry : item) : [...entries, entry];
  return { config: proxyList(next, config.selectedId, config.enabled), auth };
}
