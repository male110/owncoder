import { fork } from "node:child_process";

// Server-only build adapter. Native UI operations are excluded by workspace-ipc.
export const app = { getLocale: () => Intl.DateTimeFormat().resolvedOptions().locale };
export const safeStorage = { isEncryptionAvailable: () => false };
export const utilityProcess = {
  fork(entry: string) {
    const child = fork(entry, [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    child.on("error", error => console.error("[SSH] Index worker error", error.name));
    return Object.assign(child, {
      postMessage(data: unknown) {
        if (child.connected) child.send({ data });
      },
    });
  },
};

// Unsupported desktop-only imports fail closed if called accidentally.
export const BrowserWindow = undefined, Notification = undefined, Menu = undefined;
export const dialog = undefined, shell = undefined, ipcMain = undefined;
