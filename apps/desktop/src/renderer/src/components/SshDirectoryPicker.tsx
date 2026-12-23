import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { useI18n } from "../i18n";

type Directory = Awaited<ReturnType<typeof window.owncoder.listSshDirectories>>;

export function pickSshDirectory(): Promise<string | null> {
  return new Promise(resolve => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    root.render(<SshDirectoryPicker finish={path => {
      root.unmount();
      container.remove();
      resolve(path);
    }} />);
  });
}

function SshDirectoryPicker({ finish }: { finish: (path: string | null) => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

  async function browse(input: string) {
    setBusy(true);
    setError("");
    try {
      const result = await window.owncoder.listSshDirectories(input);
      setDirectory(result);
      setPath(result.root);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    dialog.current!.showModal();
    void browse("");
  }, []);

  return <dialog ref={dialog} className="ssh-dialog" onCancel={() => finish(null)}>
    <header><strong>{t("添加项目")} · {window.owncoder.sshHost}</strong><span />
      <button className="ghost" onClick={() => finish(null)}>{t("取消")}</button>
    </header>
    <form onSubmit={event => { event.preventDefault(); if (!busy) void browse(path); }}>
      <label>{t("远程目录")}<input value={path} disabled={busy} onChange={event => setPath(event.target.value)} /></label>
      <button disabled={busy}>{busy ? t("加载中…") : t("浏览目录")}</button>
      {error && <div role="alert" className="editor-error">{error}</div>}
      {directory && <div className="ssh-browser" style={{ maxHeight: "45vh" }}>
        <button type="button" className="ghost" disabled={busy} onClick={() => void browse(directory.parent)}>../</button>
        {directory.directories.map(name => <button type="button" key={name} className="ghost" disabled={busy}
          onClick={() => void browse(`${directory.root === "/" ? "" : directory.root}/${name}`)}>▸ {name}/</button>)}
      </div>}
      <button type="button" disabled={busy || path !== directory?.root || !!error} onClick={() => finish(path)}>{t("添加项目")}</button>
    </form>
  </dialog>;
}
