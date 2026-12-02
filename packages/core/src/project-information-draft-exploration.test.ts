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

it("提供 grep 并可在工作区文件中搜索内容", async () => {
  await mkdir(join(workspaceRoot, "src"));
  await writeFile(join(workspaceRoot, "src", "main.ts"), "export const value = 'Needle';\n");

  expect(session.tools.map((tool) => tool.function.name)).toEqual(["list_dir", "read_file", "grep"]);
  const result = await callTool("grep", { query: "needle", path: "src" });
  expect(result.ok).toBe(true);
  expect(result.output).toBe("src/main.ts:1:export const value = 'Needle';");

  const unknown = await callTool("glob", { pattern: "*" });
  expect(unknown.ok).toBe(false);
  expect(unknown.output).toContain("未知工具 glob");
});

it("未知工具、缺参、非法数量和路径不存在均返回具体错误", async () => {
  for (const [name, args, expected] of [
    ["unknown_tool", {}, "可用工具："],
    ["list_dir", { file_path: "missing" }, "ENOENT"],
    ["read_file", { file_path: "missing" }, "ENOENT"],
    ["read_file", { file_path: "missing", limit: -1 }, "非负安全整数"],
  ] as const) {
    const result = await callTool(name, args);
    expect(result.ok).toBe(false);
    expect(result.output).toContain(expected);
    expect(result.output).toContain(name);
  }
});

it("读取和列目录拒绝词法越界与链接越界，并给出真实原因", async () => {
  const outside = await mkdtemp(join(tmpdir(), "owncoder-draft-outside-"));
  try {
    await writeFile(join(outside, "secret.txt"), "secret needle");
    await symlink(outside, join(workspaceRoot, "external"), process.platform === "win32" ? "junction" : "dir");
    for (const name of ["read_file", "list_dir", "grep"]) {
      const path = name === "read_file" ? join(outside, "secret.txt") : outside;
      const result = await callTool(name, name === "grep" ? { file_path: path, pattern: "needle" } : { file_path: path });
      expect(result.ok).toBe(false);
      expect(result.output).toContain("路径超出工作区");
    }
    const linked = await callTool("read_file", { file_path: "external/secret.txt" });
    expect(linked.ok).toBe(false);
    expect(linked.output).toContain("路径超出工作区");
    expect(linked.output).not.toContain("secret needle");
    const searchedLink = await callTool("grep", { pattern: "needle", file_path: "external" });
    expect(searchedLink.ok).toBe(false);
    expect(searchedLink.output).toContain("路径超出工作区");
    expect(searchedLink.output).not.toContain("secret needle");
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});


it("预加载目录树复用真实 listing：满足 rootListed、记录子目录证据并排除产物目录", async () => {
  await mkdir(join(workspaceRoot, "apps", "web", "src"), { recursive: true });
  await mkdir(join(workspaceRoot, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(workspaceRoot, "apps", "web", "src", "main.ts"), "export {};\n");

  const tree = await session.preloadDirectoryTree();
  expect(tree).toBeDefined();
  expect(tree!.startsWith(".\n")).toBe(true);
  expect(tree).toContain("apps/");
  expect(tree).toContain("src/");
  expect(tree).toContain("main.ts (11B)");
  expect(tree).not.toContain("node_modules");
  expect(session.rootListed).toBe(true);
  const evidence = session.getEvidence();
  expect(evidence?.workspace.directory).toBe(".");
  expect(evidence?.workspace.hasProject).toBe(true);
  expect(evidence?.children.map(({ directory }) => directory).sort()).toEqual(["apps", "apps/web", "apps/web/src"]);
});

it("预加载对深度与条目超限显式标注省略，空工作区仍满足 rootListed", async () => {
  const deep = join(workspaceRoot, "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m");
  await mkdir(deep, { recursive: true });
  await writeFile(join(deep, "leaf.txt"), "x");
  const wide = join(workspaceRoot, "wide");
  await mkdir(wide);
  await Promise.all(Array.from({ length: 201 }, (_, index) =>
    writeFile(join(wide, `f${String(index).padStart(3, "0")}.txt`), "x"),
  ));

  const tree = await session.preloadDirectoryTree();
  expect(tree).toContain("达到深度上限未展开");
  expect(tree).toContain("其余 1 条已省略");
  expect(tree).not.toContain("leaf.txt");
  expect(session.rootListed).toBe(true);

  const emptyRoot = await mkdtemp(join(tmpdir(), "owncoder-draft-empty-"));
  try {
    const empty = createDraftExplorationSession({ workspaceRoot: emptyRoot, scrub: (text) => text });
    const emptyTree = await empty.preloadDirectoryTree();
    expect(emptyTree).toBe(".");
    expect(empty.rootListed).toBe(true);
    expect(empty.getEvidence()?.workspace.hasProject).toBe(false);
  } finally {
    await rm(emptyRoot, { recursive: true, force: true });
  }
});

it("已完整注入的目录 list_dir 复用注入快照，被排除/超深/省略目录仍返回真实最新 listing", async () => {
  await mkdir(join(workspaceRoot, "src"), { recursive: true });
  await mkdir(join(workspaceRoot, "node_modules", "pkg"), { recursive: true });
  const deep = join(workspaceRoot, "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m");
  await mkdir(deep, { recursive: true });
  await writeFile(join(deep, "leaf.txt"), "x");
  await writeFile(join(workspaceRoot, "src", "main.ts"), "export {};\n");
  const wide = join(workspaceRoot, "wide");
  await mkdir(wide);
  await Promise.all(Array.from({ length: 201 }, (_, index) =>
    writeFile(join(wide, `f${String(index).padStart(3, "0")}.txt`), "x"),
  ));

  const tree = await session.preloadDirectoryTree();
  expect(tree).toContain("达到深度上限未展开");
  expect(tree).toContain("其余 1 条已省略");

  // 预加载后新增文件：已注入目录仍返回注入时的快照，不重新读盘。
  await writeFile(join(workspaceRoot, "src", "added.ts"), "x");
  const cachedSrc = await listDirectory("src");
  expect(cachedSrc.ok).toBe(true);
  expect(cachedSrc.output).toBe("main.ts (11B)");
  const cachedRoot = await listDirectory(".");
  expect(cachedRoot.ok).toBe(true);
  expect(cachedRoot.output.split("\n").sort()).toEqual(["a/", "node_modules/", "src/", "wide/"]);
  expect(session.rootListed).toBe(true);

  // 被排除目录、深度到顶未展开目录、条目被省略目录：不缓存，返回真实最新 listing。
  await writeFile(join(workspaceRoot, "node_modules", "pkg", "dep.js"), "x");
  const excluded = await listDirectory("node_modules/pkg");
  expect(excluded.ok).toBe(true);
  expect(excluded.output).toBe("dep.js (1B)");
  const beyondDepth = await listDirectory("a/b/c/d/e/f/g/h/i/j/k/l/m");
  expect(beyondDepth.ok).toBe(true);
  expect(beyondDepth.output).toBe("leaf.txt (1B)");
  await writeFile(join(wide, "extra.txt"), "x");
  const omittedDir = await listDirectory("wide");
  expect(omittedDir.ok).toBe(true);
  expect(omittedDir.output.split("\n")).toHaveLength(202);
  expect(omittedDir.output).toContain("extra.txt (1B)");
});

it("预加载后目录被替换为越界链接时，缓存命中的 list_dir 仍失败且不泄露外部内容", async () => {
  const outside = await mkdtemp(join(tmpdir(), "owncoder-draft-cache-outside-"));
  try {
    await mkdir(join(workspaceRoot, "src"));
    await writeFile(join(workspaceRoot, "src", "main.ts"), "export {};\n");
    await session.preloadDirectoryTree();
    await writeFile(join(outside, "secret.txt"), "secret needle");
    await rm(join(workspaceRoot, "src"), { recursive: true, force: true });
    await symlink(outside, join(workspaceRoot, "src"), process.platform === "win32" ? "junction" : "dir");
    const result = await listDirectory("src");
    expect(result.ok).toBe(false);
    expect(result.output).not.toContain("secret needle");
    expect(result.output).not.toContain("main.ts");
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

it("预加载与 list_dir 一致地跳过链接条目不泄露外部内容，根不可用时回退自行探索", async () => {
  const outside = await mkdtemp(join(tmpdir(), "owncoder-draft-preload-outside-"));
  try {
    await writeFile(join(outside, "secret.txt"), "secret needle");
    await symlink(outside, join(workspaceRoot, "external"), process.platform === "win32" ? "junction" : "dir");
    const listed = await listDirectory(".");
    const tree = await session.preloadDirectoryTree();
    // 链接条目在 list_dir 中即被过滤，预加载树同样不出现，也不递归进入外部目录。
    expect(listed.output).not.toContain("external");
    expect(tree).not.toContain("external");
    expect(tree).not.toContain("secret");
    expect(session.rootListed).toBe(true);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }

  const missing = createDraftExplorationSession({ workspaceRoot: join(workspaceRoot, "not-exists"), scrub: (text) => text });
  expect(await missing.preloadDirectoryTree()).toBeUndefined();
  expect(missing.rootListed).toBe(false);
});


it("grep 保守跳过二进制与超大文件并显式标注，命中仍按遍历顺序返回", async () => {
  await mkdir(join(workspaceRoot, "src"));
  await writeFile(join(workspaceRoot, "src", "a.ts"), "needle one\n");
  await writeFile(join(workspaceRoot, "src", "b.bin"), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01]));
  await writeFile(join(workspaceRoot, "src", "c.ts"), "needle two\n");
  await writeFile(join(workspaceRoot, "huge.txt"), `${"needle ".repeat(400_000)}\n`);

  const result = await callTool("grep", { pattern: "needle", path: "." });
  expect(result.ok).toBe(true);
  expect(result.output).toContain("src/a.ts:1:needle one");
  expect(result.output).toContain("src/c.ts:1:needle two");
  expect(result.output.indexOf("src/a.ts")).toBeLessThan(result.output.indexOf("src/c.ts"));
  expect(result.output).toContain("[已跳过的文件]");
  expect(result.output).toContain("src/b.bin（含 NUL 字节，疑似二进制，grep 已跳过）");
  expect(result.output).toContain("huge.txt（超过 2097152 字节，grep 已跳过；可用 read_file 读取）");
  expect(result.output).not.toContain("huge.txt:1:");

  const limited = await callTool("grep", { pattern: "needle", path: "src", limit: 1 });
  expect(limited.ok).toBe(true);
  expect(limited.output.split("\n")[0]).toBe("src/a.ts:1:needle one");
  expect(limited.output).not.toContain("src/c.ts:1:");
});
