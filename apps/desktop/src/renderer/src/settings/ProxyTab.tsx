import { useState } from "react";
import { proxyAddress, proxyEntries } from "@owncoder/settings";
import type { ProxyCredentials } from "@owncoder/settings";
import { useI18n } from "../i18n";
import { DIRECT, proxyDraft, proxyFormState, proxyList, submitProxy } from "./llm-proxy";
import type { ProxySettings } from "./llm-proxy";

interface ProxyTabProps {
  configured?: ProxySettings;
  savedProxy?: ProxySettings;
  saving: boolean;
  onCommit: (proxy: ProxySettings, auth?: { id: string; input: ProxyCredentials }) => void;
}

type Draft = ReturnType<typeof proxyDraft>;

export function ProxyTab({ configured = DIRECT, savedProxy, saving, onCommit }: ProxyTabProps) {
  const { t: tr } = useI18n();
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState("");
  const entries = proxyEntries(configured);
  const selected = configured.selectedId ?? entries[0]?.id;
  const original = entries.find((entry) => entry.id === draft?.id);
  const { pending } = proxyFormState(configured, savedProxy);
  const locked = saving || !!draft;

  function update(fields: Partial<Draft>) {
    if (draft) setDraft({ ...draft, ...fields });
    setError("");
  }

  function save() {
    if (!draft) return;
    const result = submitProxy(configured, draft);
    if (!result.config) {
      setError(result.error === "address" ? tr("请输入不含协议的主机名或 IP，端口为 1–65535。")
        : result.error === "changed" ? tr("代理地址已变更，请重新填写或清除认证信息。")
        : tr("用户名和密码均须为 1–255 字节，HTTP(S) 用户名不能包含冒号。"));
      return;
    }
    onCommit(result.config, result.auth);
    setDraft(undefined);
  }

  return (
    <div className="form">
      <label className="check">
        <input type="checkbox" checked={configured.enabled} disabled={locked || !entries.length}
          onChange={(e) => onCommit(proxyList(entries, selected, e.target.checked))} />
        {tr("全局 LLM 代理")}
      </label>
      <div className="hint">{tr("仅用于所有提供商的对话和模型列表。关闭后直连。")}</div>
      {!entries.length && !draft && <div className="hint">{tr("暂无代理，添加后可开启全局 LLM 代理。")}</div>}
      {entries.map((entry) => (
        <div className="proxy-row" key={entry.id}>
          <label className="check">
            <input type="radio" name="llm-proxy" checked={selected === entry.id} disabled={locked}
              onChange={() => onCommit(proxyList(entries, entry.id, configured.enabled))} />
            <span>{proxyAddress(entry)}</span>
          </label>
          <span className="hint">{entry.authId ? tr("已设置认证") : tr("无认证")}</span>
          <button type="button" disabled={locked} onClick={() => setDraft(proxyDraft(entry))}>{tr("编辑")}</button>
          <button type="button" disabled={locked} onClick={() => onCommit(proxyList(
            entries.filter((item) => item.id !== entry.id), selected, configured.enabled && selected !== entry.id,
          ))}>{tr("删除")}</button>
        </div>
      ))}
      {!draft ? (
        <div><button type="button" disabled={saving} onClick={() => setDraft(proxyDraft())}>+ {tr("添加代理")}</button></div>
      ) : (
        <fieldset className="proxy-editor" disabled={saving}>
          <legend>{original ? tr("编辑") : tr("添加代理")}</legend>
          <div className="proxy-fields">
            <label>{tr("协议")}
              <select value={draft.protocol} onChange={(e) => update({ protocol: e.target.value as Draft["protocol"] })}>
                <option value="http">HTTP</option><option value="https">HTTPS</option><option value="socks5">SOCKS5</option>
              </select>
            </label>
            <label>{tr("服务器地址")}
              <input placeholder="127.0.0.1" value={draft.host} onChange={(e) => update({ host: e.target.value })} />
            </label>
            <label>{tr("端口")}
              <input inputMode="numeric" placeholder={draft.protocol === "socks5" ? "1080" : "7890"}
                value={draft.port} onChange={(e) => update({ port: e.target.value })} />
            </label>
          </div>
          <label>{tr("代理认证")}
            <select value={draft.mode} onChange={(e) => update({ mode: e.target.value as Draft["mode"], username: "", password: "" })}>
              {original?.authId && <option value="keep">{tr("保留现有认证")}</option>}
              <option value="none">{original?.authId ? tr("清除认证") : tr("无认证")}</option>
              <option value="replace">{tr("用户名和密码")}</option>
            </select>
          </label>
          {draft.mode === "replace" && (
            <div className="proxy-fields">
              <label>{tr("用户名")}<input autoComplete="off" value={draft.username} onChange={(e) => update({ username: e.target.value })} /></label>
              <label>{tr("密码")}<input type="password" autoComplete="new-password" value={draft.password} onChange={(e) => update({ password: e.target.value })} /></label>
            </div>
          )}
          {error && <div role="alert">{error}</div>}
          <div className="proxy-row">
            <button type="button" onClick={save}>{tr("保存")}</button>
            <button type="button" onClick={() => { setDraft(undefined); setError(""); }}>{tr("取消")}</button>
          </div>
        </fieldset>
      )}
      {pending && <div className="proxy-row" role="status">
        <span className="hint">{tr("代理设置尚未生效，保存成功后可获取模型列表。")}</span>
        {!locked && <button type="button" onClick={() => onCommit(configured)}>{tr("重新保存")}</button>}
      </div>}
    </div>
  );
}
