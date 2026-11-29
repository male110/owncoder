import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createDraftExplorationSession } from "./project-information-draft-exploration.ts";

let workspaceRoot: string;
let session: ReturnType<typeof createDraftExplorationSession>;

beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), "owncoder-draft-exploration-"));
  session = createDraftExplorationSession({ workspaceRoot, scrub: (text) => text });
});

afterEach(async () => {
  await rm(workspaceRoot, { recursive: true, force: true });
});

const listDirectory = (path: string) => session.execute("list_dir", JSON.stringify({ path }));

it("可在未列父目录前直接列出深层目录，并可重复列出根目录", async () => {
  await mkdir(join(workspaceRoot, "apps", "web", "src"), { recursive: true });
  await writeFile(join(workspaceRoot, "apps", "web", "src", "main.ts"), "export {};\n");

  const deep = await listDirectory("apps/web/src");
  expect(deep.ok).toBe(true);
  expect(deep.output).toContain("main.ts");
  expect(session.rootListed).toBe(false);
  expect(session.getEvidence()?.workspace.directory).toBe("apps/web/src");

  const firstRoot = await listDirectory(".");
  const secondRoot = await listDirectory(".");
  expect(firstRoot.ok).toBe(true);
  expect(secondRoot.ok).toBe(true);
  expect(session.rootListed).toBe(true);
  expect(session.getEvidence()?.workspace.facts).toEqual(["apps/"]);
});

it("不存在的路径和文件路径仍不能作为目录列出", async () => {
  await writeFile(join(workspaceRoot, "README.md"), "project\n");

  const missing = await listDirectory("missing");
  const file = await listDirectory("README.md");

  expect(missing.ok).toBe(false);
  expect(file.ok).toBe(false);
});

it("拒绝越界路径和非法参数", async () => {
  const outside = await listDirectory("../outside");
  const invalid = await session.execute("list_dir", JSON.stringify({ path: 42 }));

  expect(outside.ok).toBe(false);
  expect(invalid.ok).toBe(false);
});

it("目录完整返回，不受旧条目数与字节预算限制", async () => {
  const longName = (index: number) => `${String(index).padStart(2, "0")}-${"a".repeat(180)}.txt`;
  await Promise.all(Array.from({ length: 64 }, (_, index) =>
    writeFile(join(workspaceRoot, longName(index)), "x"),
  ));

  const result = await listDirectory(".");

  expect(result.ok).toBe(true);
  expect(result.output).not.toContain("[结果已截断]");
  expect(result.output.split("\n")).toHaveLength(64);
  expect(Buffer.byteLength(result.output)).toBeGreaterThan(8 * 1024);
});

const callTool = (name: string, args: Record<string, unknown>) => session.execute(name, JSON.stringify(args));

it("未经列目录可直接读大文件，保留行号并支持参数别名", async () => {
  const content = "x".repeat(700_000);
  await writeFile(join(workspaceRoot, "large.txt"), `${content}\nsecond\n`);
  const full = await callTool("read_file", { file_path: "large.txt" });
  expect(full.ok).toBe(true);
  expect(full.output).toContain(`1|${content}`);
  expect(full.output).toContain("2|second");
  const part = await callTool("read_file", { dir_path: "large.txt", startLine: 2, maxResults: 1 });
  expect(part.ok).toBe(true);
  expect(part.output.trim()).toBe("2|second");
});

it("glob 支持现场 file_path 参数并完整返回超过 100 项及隐藏和产物目录", async () => {
  await mkdir(join(workspaceRoot, "maku-framework", "node_modules", ".hidden"), { recursive: true });
  await writeFile(join(workspaceRoot, ".gitignore"), "maku-framework/\n");
  await Promise.all(Array.from({ length: 105 }, (_, i) =>
    writeFile(join(workspaceRoot, "maku-framework", "node_modules", ".hidden", `Entity${i}.java`), "class Entity {}"),
  ));
  await writeFile(join(workspaceRoot, "maku-framework", "BaseEntity.java"), "class BaseEntity {}");
  const exact = await callTool("glob", { file_path: "maku-framework", pattern: "**/BaseEntity.java" });
  expect(exact.ok).toBe(true);
  expect(exact.output).toBe("maku-framework/BaseEntity.java");
  const byFilePath = await callTool("glob", { file_path: "maku-framework", pattern: "**/*.java" });
  expect(byFilePath.ok).toBe(true);
  const all = await callTool("glob", { directory: "maku-framework", query: "**/*.java" });
  expect(all.ok).toBe(true);
  expect(byFilePath.output).toBe(all.output);
  expect(all.output.split("\n")).toHaveLength(106);
  expect(all.output).toContain("node_modules/.hidden/Entity104.java");
  const page = await callTool("glob", { file_path: "maku-framework", glob: "**/*.java", offset: 1, head_limit: 2 });
  expect(page.ok).toBe(true);
  expect(page.output.split("\n").filter((line) => line.endsWith(".java"))).toEqual(all.output.split("\n").slice(1, 3));
});

it("grep 无默认结果、文件大小、文件名和忽略目录限制，支持输出参数", async () => {
  await mkdir(join(workspaceRoot, "dist"));
  await writeFile(join(workspaceRoot, ".gitignore"), "dist/\n");
  await writeFile(join(workspaceRoot, "dist", "large.min.js"), `${"x".repeat(2 * 1024 * 1024 + 1)}\n${"needle\n".repeat(45)}`);
  const all = await callTool("grep", { query: "needle", dir_path: ".", ignore_case: false });
  expect(all.ok).toBe(true);
  expect(all.output.split("\n")).toHaveLength(45);
  const files = await callTool("grep", { pattern: "needle", outputMode: "files_with_matches" });
  expect(files.output).toBe("dist/large.min.js");
  const page = await callTool("grep", { pattern: "needle", headLimit: 2, offset: 1 });
  expect(page.ok).toBe(true);
  expect(page.output).toContain("dist/large.min.js:3:needle");
});

it("未知工具、缺参、非法数量和路径不存在均返回具体错误", async () => {
  for (const [name, args, expected] of [
    ["unknown_tool", {}, "可用工具："],
    ["glob", { file_path: "." }, "缺少 pattern"],
    ["list_dir", { file_path: "missing" }, "ENOENT"],
    ["grep", { pattern: "x", file_path: "missing" }, "ENOENT"],
    ["glob", { pattern: "**/*", file_path: "missing" }, "ENOENT"],
    ["read_file", { file_path: "missing" }, "ENOENT"],
    ["read_file", { file_path: "missing", limit: -1 }, "非负安全整数"],
    ["glob", { pattern: "*", maxResults: -1 }, "非负安全整数"],
    ["grep", { pattern: "x", output_mode: "invalid" }, "output_mode"],
  ] as const) {
    const result = await callTool(name, args);
    expect(result.ok).toBe(false);
    expect(result.output).toContain(expected);
    expect(result.output).toContain(name);
  }
});

it("搜索和读取拒绝词法越界与链接越界，并给出真实原因", async () => {
  const outside = await mkdtemp(join(tmpdir(), "owncoder-draft-outside-"));
  try {
    await writeFile(join(outside, "secret.txt"), "secret needle");
    await symlink(outside, join(workspaceRoot, "external"), process.platform === "win32" ? "junction" : "dir");
    for (const name of ["glob", "grep", "read_file", "list_dir"]) {
      const path = name === "read_file" ? join(outside, "secret.txt") : outside;
      const result = await callTool(name, { file_path: path, pattern: "needle" });
      expect(result.ok).toBe(false);
      expect(result.output).toContain("路径超出工作区");
    }
    for (const name of ["glob", "grep"]) {
      const result = await callTool(name, { pattern: name === "glob" ? "**/*" : "needle" });
      expect(result.ok).toBe(false);
      expect(result.output).toContain("external");
      expect(result.output).toContain("路径超出工作区");
      expect(result.output).not.toContain("secret needle");
    }
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
