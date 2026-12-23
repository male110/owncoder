/**
 * IPC handlers: workspace / project / file operations.
 */
import { dialog, shell } from "electron";
import { workspaceIpc as ipcMain } from "../workspace-ipc";
import { homedir } from "node:os";
import { promises as fs } from "node:fs";
import { dirname, join, relative } from "node:path";
import { indexHost } from "../index-host";
import { disposePtysForWorkspace } from "../pty";
import { searchWorkspaceFiles } from "../workspace-search";
import { remoteFile } from "../remote";
import type { IpcContext } from "./types";

const LIST_DIR_IGNORE = new Set([
  "node_modules",
  ".git",
  ".owncoder",
  ".owncode",
  "dist",
  "out",
  "target",
  ".pnpm",
  ".vite",
]);

export type WorkspaceDirEntryDto = {
  name: string;
  path: string;
  kind: "file" | "dir";
};

export function registerWorkspaceHandlers(ctx: IpcContext): void {
  ipcMain.handle("workspace:remoteFile", (event, request) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error("Invalid SSH caller");
    return remoteFile(request);
  });
  const { session, recentStore, openWorkspaceRoot, switchWorkspaceRoot, resolveWorkspacePath } = ctx;

  ipcMain.handle("workspace:directories", async (_e, path: string) => {
    if (typeof path !== "string" || path.length > 4096 || (path && !path.startsWith("/"))) throw new Error("Invalid directory");
    const root = await fs.realpath(path || homedir());
    const directories: string[] = [];
    for await (const entry of await fs.opendir(root)) {
      if (entry.isDirectory()) directories.push(entry.name);
      if (directories.length >= 2000) break;
    }
    return { root, parent: dirname(root), directories: directories.sort() };
  });

  ipcMain.handle("workspace:openDialog", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    if (result.canceled || result.filePaths.length === 0) return null;
    return openWorkspaceRoot(result.filePaths[0]!);
  });

  ipcMain.handle("workspace:reopenLast", async () => {
    const recent = recentStore.load().lastWorkspace;
    if (!recent) return null;
    return openWorkspaceRoot(recent.root);
  });

  ipcMain.handle("workspace:getRecent", () => recentStore.load());

  ipcMain.handle("workspace:listProjects", () => recentStore.listProjects());

  ipcMain.handle("workspace:moveProject", (_e, root: string, targetRoot: string, after: boolean) =>
    recentStore.moveProject(root, targetRoot, after));

  ipcMain.handle("workspace:removeProject", async (_e, root: string) => {
    try {
      await session.closeWorkspace(root);
    } catch (error) {
      console.warn(`[workspace] Failed to close project ${root}:`, error);
    }
    try {
      indexHost.stopForWorkspace(root);
    } catch (error) {
      console.warn(`[workspace] Failed to stop project index ${root}:`, error);
    }
    try {
      disposePtysForWorkspace(root);
    } catch (error) {
      console.warn(`[workspace] Failed to close project terminals ${root}:`, error);
    }
    recentStore.removeProject(root);
    return recentStore.listProjects();
  });

  ipcMain.handle("workspace:openPath", (_e, root: string) => openWorkspaceRoot(root));

  // 轻量级切换工作区，不清理会话（用于已加载项目之间的快速切换）
  ipcMain.handle("workspace:switchPath", (_e, root: string) => switchWorkspaceRoot(root));

  ipcMain.handle("workspace:get", () => session.getState().workspace);


  ipcMain.handle("workspace:searchFiles", async (_e, query: string) => {
    const ws = session.getState().workspace;
    if (!ws) return [];
    return searchWorkspaceFiles(ws.root, query);
  });

  /** List one directory under a project root (non-recursive). Paths are relative to root. */
  ipcMain.handle(
    "workspace:listDir",
    async (_e, root: string, relPath = ""): Promise<WorkspaceDirEntryDto[]> => {
      const projectRoot = String(root || "").trim();
      if (!projectRoot) return [];
      const absDir = resolveWorkspacePath(projectRoot, String(relPath || "."));
      let entries;
      try {
        entries = await fs.readdir(absDir, { withFileTypes: true });
      } catch {
        return [];
      }
      const result: WorkspaceDirEntryDto[] = [];
      for (const entry of entries) {
        if (LIST_DIR_IGNORE.has(entry.name)) continue;
        // Keep common env files; skip other dot entries for a cleaner tree.
        if (
          entry.name.startsWith(".") &&
          entry.name !== ".env" &&
          entry.name !== ".env.local"
        ) {
          continue;
        }
        const full = join(absDir, entry.name);
        const rel = relative(projectRoot, full).replace(/\\/g, "/");
        if (entry.isDirectory()) {
          result.push({ name: entry.name, path: rel, kind: "dir" });
        } else if (entry.isFile()) {
          result.push({ name: entry.name, path: rel, kind: "file" });
        }
      }
      result.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return result;
    },
  );

  ipcMain.handle("workspace:showInFolder", async (_e, root: string, relPath: string) => {
    const projectRoot = String(root || "").trim();
    if (!projectRoot) throw new Error("No workspace root");
    const abs = resolveWorkspacePath(projectRoot, String(relPath || "."));
    const stat = await fs.stat(abs);
    if (stat.isDirectory()) {
      const error = await shell.openPath(abs);
      if (error) throw new Error(error);
      return;
    }
    shell.showItemInFolder(abs);
  });

  ipcMain.handle("workspace:readFile", async (_e, path: string) => {
    const ws = session.getState().workspace;
    if (!ws) throw new Error("No workspace open");
    const abs = resolveWorkspacePath(ws.root, String(path || ""));
    return fs.readFile(abs, "utf8");
  });

  ipcMain.handle("workspace:writeFile", async (_e, path: string, content: string) => {
    const ws = session.getState().workspace;
    if (!ws) throw new Error("No workspace open");
    const relPath = String(path || "");
    const abs = resolveWorkspacePath(ws.root, relPath);
    await fs.mkdir(dirname(abs), { recursive: true });
    await fs.writeFile(abs, String(content ?? ""), "utf8");
    return { path: relPath };
  });
}
