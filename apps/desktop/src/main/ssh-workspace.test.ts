import { describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { prepareServer, remoteCommand, deploymentError } from "./ssh-deploy";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { WorkspaceLink, readPackets, writePacket } from "./ssh-protocol";
import { RecentStore } from "./recent-store";
import { createSessionFile, saveSessionById, loadSessionById, listSessionMetas } from "../../../../packages/core/src/session-store";
import { toolWrite } from "../../../../packages/core/src/harness/tools/write-file";
import { toolBash } from "../../../../packages/core/src/harness/tools/bash";
import type { ToolContext } from "../../../../packages/core/src/harness/tools/types";
import { getGitStatus } from "../../../../packages/core/src/git";

const ipc = vi.hoisted(() => ({ handle: vi.fn(), on: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: ipc }));

describe("SSH workspace", () => {
  it("installs once, retries interrupted upgrades and reuses matching builds", async () => {
    const root = await mkdtemp(join(tmpdir(), "owncoder-deploy-"));
    try {
      await mkdir(join(root, "scripts"));
      await mkdir(join(root, "server-dist"));
      await writeFile(join(root, "scripts/owncoder-ssh"), "printf 'test'\r\n");
      for (const v of ["1.0", "1.1"]) await writeFile(join(root, `server-dist/owncoder-${v}-linux-arm64.tar.gz`), "abc");
      const installed = new Set<string>();
      let uploads = 0;
      const run = async (host: string, command: string, _signal: AbortSignal, file?: string) => {
        expect(host).toBe("server");
        const version = command.split(" owncoder ")[1]!.split(" ")[1]!;
        if (!file) return `OWNCODER_SERVER:arm64:${installed.has(version) ? "ready" : "missing"}\n`;
        expect(file).toContain(`owncoder-${version}-linux-arm64.tar.gz`);
        expect(command).toMatch(/arm64 ba7816bf[0-9a-f]{56}$/);
        if (++uploads === 2) throw new Error("interrupted");
        installed.add(version);
        return "";
      };
      const connect = (v: string) => prepareServer("server", v, root, new AbortController().signal, vi.fn(), run);
      expect((await connect("1.0")).at(-1)).toMatch(/start 1\.0$/);
      expect(await connect("1.0")).toContain("-oStrictHostKeyChecking=yes");
      expect(uploads).toBe(1);
      await expect(connect("1.1")).rejects.toThrow("interrupted");
      expect([...installed]).toEqual(["1.0"]);
      await connect("1.1");
      expect([...installed]).toEqual(["1.0", "1.1"]);
      await expect(connect("1.2")).rejects.toThrow("owncoder-1.2-linux-arm64");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed deployment parameters and reports compatibility and lock errors", () => {
    expect(() => remoteCommand("", "install", "1;invalid")).toThrow();
    expect(deploymentError("OWNCODER_ERROR:libc", 1).message).toContain("glibc");
    expect(deploymentError("", 75).message).toContain("断开");
    expect(deploymentError("OWNCODER_ERROR:checksum", 1).message).toContain("校验");
  });

  it("routes by window and never falls back after disconnect", async () => {
    const { workspaceIpc, bindRemote } = await import("./workspace-ipc");
    const local = vi.fn(() => "local");
    workspaceIpc.handle("workspace:listProjects", local);
    const handler = ipc.handle.mock.calls[0]![1];
    const sender = {} as Electron.WebContents;
    const link = new WorkspaceLink(new PassThrough(), vi.fn());
    bindRemote(sender, link);
    const pending = handler({ sender });
    expect(handler({ sender: {} })).toBe("local");
    link.close();
    await expect(pending).rejects.toThrow("disconnected");
    await expect(handler({ sender })).rejects.toThrow("disconnected");
    expect(local).toHaveBeenCalledOnce();
  });

  it("streams only workspace events, matches interleaved responses and handles binary uploads", async () => {
    const input = new PassThrough();
    const push = vi.fn();
    const link = new WorkspaceLink(new PassThrough(), push);
    readPackets(input, packet => link.receive(packet), error => { throw error; });
    const first = link.invoke("chat:send", []);
    const second = link.invoke("upload:file", []);
    input.write("diagnostic\n");
    writePacket(input, { type: "event", channel: "updates:available", value: {} });
    writePacket(input, { type: "event", channel: "chat:event", value: "中文\n" });
    writePacket(input, { type: "reply", id: 2, value: new Uint8Array([0, 255]) });
    writePacket(input, { type: "reply", id: 1, error: "remote error" });
    await expect(first).rejects.toThrow("remote error");
    expect(await second).toEqual(new Uint8Array([0, 255]));
    expect(push).toHaveBeenCalledExactlyOnceWith("chat:event", "中文\n");
    input.end();
    link.close();
  });

  it("uses server storage, real Agent tools, shell and Git across simulated reconnects", async () => {
    const base = await mkdtemp(join(tmpdir(), "owncoder-ssh-"));
    const project = join(base, "server");
    const local = join(base, "local");
    const profile = join(base, "profile");
    await mkdir(project);
    await mkdir(local);
    vi.resetModules();
    process.argv.push("--owncoder-ssh-stdio");
    const { workspaceIpc, serveWorkspace } = await import("./workspace-ipc").finally(() => process.argv.pop());
    function connect() {
      const requests = new PassThrough();
      const responses = new PassThrough();
      const link = new WorkspaceLink(requests, vi.fn());
      readPackets(responses, packet => link.receive(packet), error => { throw error; });
      serveWorkspace("test", () => responses.end(), requests, responses);
      return link;
    }
    const link = connect();
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: project });
      const ctx = { workspaceRoot: project, mode: "agent", workflow: { modes: { agent: {} }, harness: {} },
        readSet: new Set(), index: { invalidate: vi.fn() }, bashMaxChars: 10000 } as unknown as ToolContext;
      workspaceIpc.handle("workspace:openPath", () => new RecentStore(profile).ensureProject(project, "server"));
      workspaceIpc.handle("workspace:listProjects", () => new RecentStore(profile).listProjects());
      workspaceIpc.handle("sessions:create", async () => {
        const { meta, session } = await createSessionFile(project, { title: "ssh" });
        await saveSessionById(project, meta.id, { ...session, history: [{ role: "user", content: "hello" }] });
        return meta.id;
      });
      workspaceIpc.handle("sessions:list", () => listSessionMetas(project));
      workspaceIpc.handle("chat:history", (_event, id) => loadSessionById(project, id));
      workspaceIpc.handle("test:write", () => toolWrite(ctx, "server.txt", "server only"));
      workspaceIpc.handle("test:shell", () => toolBash(ctx, "git status --short"));
      workspaceIpc.handle("git:status", () => getGitStatus(project));
      await link.invoke("workspace:openPath", []);
      const id = await link.invoke("sessions:create", []);
      expect(await link.invoke("test:write", [])).toMatchObject({ ok: true });
      expect(await readFile(join(project, "server.txt"), "utf8")).toBe("server only");
      await expect(readFile(join(local, "server.txt"))).rejects.toThrow();
      expect(await link.invoke("test:shell", [])).toMatchObject({ output: expect.stringContaining("server.txt") });
      expect(await link.invoke("git:status", [])).toMatchObject({ isRepo: true, dirty: true });
      link.close();
      const next = connect();
      try {
        expect(await next.invoke("workspace:listProjects", [])).toContainEqual(expect.objectContaining({ root: project }));
        expect(await next.invoke("sessions:list", [])).toMatchObject({ sessions: expect.arrayContaining([expect.objectContaining({ id })]) });
        expect(await next.invoke("chat:history", [id])).toMatchObject({ history: [{ content: "hello" }] });
        await expect(next.invoke("workspace:remoteFile", [])).rejects.toThrow("Unsupported");
      } finally { next.close(); }
    } finally {
      link.close();
      await rm(base, { recursive: true, force: true });
    }
  });
});
