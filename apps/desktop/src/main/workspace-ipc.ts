import { ipcMain as electronIpc } from "electron";
import type { Readable, Writable } from "node:stream";
import { pushChannels, readPackets, writePacket } from "./ssh-protocol";

export const serving = !process.versions.electron && process.argv.includes("--owncoder-ssh-stdio");
type Handler = Parameters<Electron.IpcMain["handle"]>[1];
type Listener = (event: Electron.IpcMainEvent, ...args: any[]) => void;
const handlers = new Map<string, Handler>();
const listeners = new Map<string, Listener>();
const remoteLinks = new WeakMap<Electron.WebContents, import("./ssh-protocol").WorkspaceLink>();
const unavailable = new Set(["workspace:remoteFile", "workspace:openDialog", "workspace:showInFolder", "shell:openPath", "settings:importModels", "settings:exportModels", "security:pickAndPreview"]);

// Binding is immutable for the lifetime of a webContents, including after transport failure.
export function bindRemote(contents: Electron.WebContents, link: import("./ssh-protocol").WorkspaceLink) {
  remoteLinks.set(contents, link);
}

export const workspaceIpc = {
  handle(channel: string, handler: Handler) {
    if (serving) {
      if (!unavailable.has(channel)) handlers.set(channel, handler);
      return;
    }
    electronIpc.handle(channel, (event, ...args) => {
      const remote = remoteLinks.get(event?.sender);
      if (!remote) return handler(event, ...args);
      if (unavailable.has(channel)) throw new Error("Unavailable in SSH workspace");
      return remote.invoke(channel, args);
    });
  },
  on(channel: string, listener: Listener) {
    if (serving) {
      listeners.set(channel, listener);
      return;
    }
    electronIpc.on(channel, (event, ...args) => {
      const remote = remoteLinks.get(event.sender);
      if (!remote) return listener(event, ...args);
      try { remote.send(channel, args); }
      catch (error) { console.error("[SSH] send failed", error); remote.close(); }
    });
  },
};

export function pushRemote(channel: string, value: unknown) {
  if (!pushChannels.has(channel)) throw new Error("Unknown SSH event");
  writePacket(process.stdout, { type: "event", channel, value });
}

export function serveWorkspace(version: string, stop: () => void, input: Readable = process.stdin, output: Writable = process.stdout) {
  const fail = (error?: Error) => {
    console.error("[SSH] workspace stream closed:", error?.name ?? "invalid request");
    stop();
  };
  output.on("error", fail);
  input.once("end", stop);
  readPackets(input, packet => {
    if ((packet.type !== "invoke" && packet.type !== "send") || !Array.isArray(packet.args) || !Number.isSafeInteger(packet.id)) return fail();
    // Workspace controllers don't use native event methods. Native-only handlers are excluded above.
    if (packet.type === "send") {
      listeners.get(packet.channel)?.({} as Electron.IpcMainEvent, ...packet.args);
      return;
    }
    const { id, channel, args } = packet;
    void Promise.resolve().then(() => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Unsupported SSH operation: ${channel}`);
      return handler({} as Electron.IpcMainInvokeEvent, ...args);
    }).then(value => writePacket(output, { type: "reply", id, value }))
      .catch(error => writePacket(output, { type: "reply", id, error: error instanceof Error ? error.message : String(error) }))
      .catch(fail);
  }, fail);
  writePacket(output, { type: "ready", version });
}
