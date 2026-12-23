import { spawn } from "node:child_process";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { validateRemoteRequest } from "./remote";
import { readPackets, WorkspaceLink } from "./ssh-protocol";
import { bindRemote } from "./workspace-ipc";
import { deploymentError, prepareServer } from "./ssh-deploy";

export function registerSshClient(getLocal: () => BrowserWindow | null, create: (host: string) => BrowserWindow, load: (win: BrowserWindow) => Promise<void>) {
  let active: BrowserWindow | undefined;
  let connecting = false;
  ipcMain.handle("ssh:disconnect", event => {
    if (active && event.sender === active.webContents) active.close();
  });
  ipcMain.handle("ssh:connect", async (event, host: string) => {
    const local = getLocal();
    if (!local || local.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame || connecting || active) throw new Error("SSH unavailable");
    validateRemoteRequest({ host, root: "/", path: "", op: "list" });
    connecting = true;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    local.once("closed", cancel);
    try {
      const args = await prepareServer(host, app.getVersion(), app.isPackaged ? process.resourcesPath : app.getAppPath(),
        controller.signal, step => local.webContents.send("ssh:progress", step));
      controller.signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const child = spawn("ssh", args, { windowsHide: true });
        let win: BrowserWindow | undefined;
        let ended = false;
        let opened = false;
        const link = new WorkspaceLink(child.stdin, (channel, value) => {
          if (win && !win.isDestroyed()) win.webContents.send(channel, value);
        });
        const timer = setTimeout(() => finish(new Error("SSH startup timeout")), 60000);
        const close = () => finish();
        function finish(error?: Error) {
          if (ended) return;
          ended = true;
          clearTimeout(timer);
          local?.off("closed", close);
          link.close();
          if (child.exitCode === null) {
            const kill = setTimeout(() => child.kill(), 5000);
            child.once("close", () => clearTimeout(kill));
            kill.unref();
          }
          active = undefined;
          if (win && !win.isDestroyed()) win.destroy();
          if (local && !local.isDestroyed()) {
            local.show();
            if (opened && error) void dialog.showMessageBox(local, { type: "warning", message: `SSH ${host} 已断开，已返回本地。未完成的远程操作结果未知，请重新连接后检查。` });
          }
          if (!opened) reject(error ?? new Error("SSH cancelled"));
        }
        local.once("closed", close);
        let diagnostic = "";
        child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-4096); });
        child.once("error", finish);
        child.stdin.on("error", finish);
        child.once("close", code => finish(deploymentError(diagnostic, code)));
        readPackets(child.stdout, packet => {
          if (ended) return;
          if (packet.type !== "ready") return link.receive(packet);
          if (win || packet.version !== app.getVersion()) return finish(new Error("OwnCoder SSH version mismatch"));
          const remote = create(host);
          win = remote;
          active = remote;
          bindRemote(remote.webContents, link);
          remote.once("closed", close);
          remote.webContents.once("render-process-gone", () => finish(new Error("SSH renderer stopped")));
          void load(remote).then(() => {
            if (ended) return;
            clearTimeout(timer);
            opened = true;
            local.hide();
            remote.show();
            resolve();
          }).catch(finish);
        }, finish);
      });
    } finally {
      local.off("closed", cancel);
      connecting = false;
    }
  });
}
