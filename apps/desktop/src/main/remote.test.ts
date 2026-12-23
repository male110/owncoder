import { describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { remoteFile, remoteProgram, validateRemoteRequest } from "./remote";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
const target = { host: "dev@server", root: "/home/dev/project" };
const read = { ...target, op: "read", path: "src/main.ts" } as const;

function respond(response: unknown) {
  const end = vi.fn();
  vi.mocked(execFile).mockImplementationOnce(((_cmd: string, _args: string[], _options: unknown, done: Function) => {
    queueMicrotask(() => done(null, JSON.stringify(response), ""));
    return { stdin: { on: vi.fn(), end } };
  }) as unknown as typeof execFile);
  return end;
}

describe("remote file bridge", () => {
  it.each(["-V", "dev@-V", "host name", "a;b", ""])('rejects invalid host %s', host => {
    expect(() => validateRemoteRequest({ ...read, host })).toThrow();
  });
  it.each(["../file", "x/../file", "/file", "", "a//b", "a\0b"])('rejects invalid path %s', path => {
    expect(() => validateRemoteRequest({ ...read, path })).toThrow();
  });
  it("sends paths and edits only over stdin and enforces host verification", async () => {
    const end = respond({ result: null });
    const request = { ...read, path: "dir/a'b.ts", op: "write", original: "before", content: "after\n" } as const;
    await remoteFile(request);
    const args = vi.mocked(execFile).mock.calls.at(-1)?.[1];
    expect(args).toEqual(expect.arrayContaining(["-oStrictHostKeyChecking=yes", "-oBatchMode=yes", target.host]));
    expect(remoteProgram).not.toContain("'");
    expect(JSON.stringify(args)).not.toContain(request.path);
    expect(end).toHaveBeenCalledWith(JSON.stringify(request));
  });
  it("accepts an empty file and rejects malformed directory entries", async () => {
    respond({ result: "" });
    expect(await remoteFile(read)).toBe("");
    respond({ result: [{ name: "../outside", directory: true }] });
    await expect(remoteFile({ ...target, op: "list", path: "" })).rejects.toThrow("Unexpected SSH response");
  });
  it("surfaces conflicting saves", async () => {
    respond({ error: "Remote file changed" });
    await expect(remoteFile({ ...read, op: "write", original: "a", content: "b" })).rejects.toThrow("Remote file changed");
  });
});
