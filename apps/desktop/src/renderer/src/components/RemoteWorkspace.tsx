import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { RemoteEntry, RemoteTarget } from "../../../shared/remote";
import { useI18n } from "../i18n";
import { EditorPane } from "./EditorPane";

export function RemoteWorkspaceButton({ collapsed }: { collapsed: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const host = window.owncoder?.sshHost;
  const label = host ? `${t("断开连接")} · ${host}` : t("SSH 远程工作区");
  function toggle() {
    if (!host) setOpen(true);
    else if (window.confirm(t("断开 SSH 并返回本地？未保存的编辑将丢失，运行中的远程任务将中止。"))) void window.owncoder.disconnectSsh();
  }
  return <>
    <button type="button" className="nav-item" title={label} onClick={toggle}>
      <svg className="nav-item-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <rect x="2" y="4" width="20" height="16" rx="2" /><path d="m6 8 4 4-4 4m6 0h6" />
      </svg>
      {!collapsed && <span className="nav-item-label">{label}</span>}
    </button>
    {open && createPortal(<RemoteWorkspace onClose={() => setOpen(false)} />, document.body)}
  </>;
}

function RemoteWorkspace({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [host, setHost] = useState("");
  const [filesOnly, setFilesOnly] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [progress, setProgress] = useState("");
  useEffect(() => window.owncoder.onSshProgress(step => {
    switch (step) {
      case "检测服务器环境和版本…":
      case "校验并上传 OwnCoder Server，首次安装可能需要几分钟…":
      case "启动服务并加载远程工作区…": setProgress(t(step));
    }
  }), [t]);
  const [root, setRoot] = useState("");
  const [target, setTarget] = useState<RemoteTarget | null>(null);
  const [directory, setDirectory] = useState("");
  const [entries, setEntries] = useState<RemoteEntry[]>([]);
  const [file, setFile] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  async function connect() {
    setError("");
    setConnecting(true);
    try {
      await window.owncoder.connectSsh(host.trim());
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setConnecting(false);
    }
  }

  async function browse(server: RemoteTarget, path: string) {
    setBusy(true);
    setError("");
    try {
      const items = await window.owncoder.listRemoteDir(server, path);
      setEntries(items.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)));
      setTarget(server);
      setDirectory(path);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  function canLeave() {
    return !saving && (!dirty || window.confirm(t("放弃未保存的远程修改？")));
  }

  function close() {
    if (!connecting && canLeave()) onClose();
  }

  return <dialog ref={dialog} className={`ssh-dialog${target ? " connected" : ""}`}
    aria-label={t("SSH 远程工作区")} onCancel={event => { event.preventDefault(); close(); }}>
    <header>
      <strong>{filesOnly ? t("SSH 远程编辑") : t("SSH 远程工作区")}</strong>
      <span>{target && `${target.host}:${target.root}`}</span>
      <button type="button" className="ghost" onClick={close} disabled={saving}>{target ? t("断开连接") : t("关闭")}</button>
    </header>
    {error && <p role="alert" className="editor-error">{error}</p>}
    {!target ? <form onSubmit={event => {
      event.preventDefault();
      if (busy || connecting) return;
      if (filesOnly) void browse({ host: host.trim(), root }, "");
      else void connect();
    }}>
      <label>{t("SSH 主机或别名")}<input autoFocus required disabled={busy || connecting} placeholder="user@host" value={host} onChange={event => setHost(event.target.value)} /></label>
      <button type="button" className="ghost" disabled={busy || connecting} onClick={() => { setFilesOnly(!filesOnly); setError(""); }}>{filesOnly ? t("SSH 远程工作区") : t("仅编辑文件（兼容模式）")}</button>
      {filesOnly ? <>
      <label>{t("远程目录")}<input required disabled={busy} placeholder="/home/user/project" value={root} onChange={event => setRoot(event.target.value)} /></label>
      <span className="hint">{t("请先在终端核验主机指纹并配置免交互 SSH 登录。服务器需有 Python 3。仅远程编辑文件，终端与 AI 仍在本地。")}</span>
      </> : <span className="hint">{t("仅连接可信主机。请先核验主机指纹、配置免交互登录。首次连接或升级会自动安装 OwnCoder Server。项目、会话、模型设置、AI 和终端均使用服务器环境。本地已有任务不会暂停。")}</span>}
      {connecting && <span role="status">{progress}</span>}
      <button type="submit" disabled={busy || connecting}>{busy || connecting ? t("加载中…") : t("连接并打开")}</button>
    </form> : <div className="ssh-workspace">
      <div className="ssh-browser">
        <div>/{directory}</div>
        <button className="ghost tiny" disabled={busy} onClick={() => void browse(target, directory)}>{busy ? t("加载中…") : t("刷新目录")}</button>
        {directory && <button className="ghost" disabled={busy} onClick={() => void browse(target, directory.split("/").slice(0, -1).join("/"))}>../</button>}
        {entries.map(entry => {
          const path = directory ? `${directory}/${entry.name}` : entry.name;
          return <button type="button" key={path} title={entry.name} className="ghost" aria-current={path === file} disabled={busy || saving}
            onClick={() => {
              if (entry.directory) void browse(target, path);
              else if (path !== file && canLeave()) {
                setDirty(false);
                setFile(path);
              }
            }}>{entry.directory ? `▸ ${entry.name}/` : entry.name}</button>;
        })}
      </div>
      {file ? <EditorPane key={file} remote={target} path={file} onDirtyChange={setDirty} onSavingChange={setSaving} />
        : <p className="hint">{t("选择远程文件开始编辑")}</p>}
    </div>}
  </dialog>;
}
