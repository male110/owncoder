import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  composeWorkspaceDirectorySection,
  mavenSummaryEntries,
  packageSummaryEntries,
  probeDirectoryTree,
  probeMavenModules,
  probeWorkspacePackages,
  PROJECT_INFORMATION_TREE_LIMITS as limits,
} from "./project-information-tree.ts";
import { validateProjectInformation } from "./project-information.ts";

let root: string;

async function put(path: string, text: string) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

async function manifest(directory: string, value: Record<string, unknown>) {
  await put(`${directory}/package.json`, JSON.stringify(value));
}

/** 多包 fixture：apps/desktop 依赖 packages/core，packages/core 依赖 packages/llm。 */
async function workspaceFixture() {
  await manifest(".", { name: "demo-root", description: "演示工作区", packageManager: "pnpm@9.15.9" });
  await manifest("apps/desktop", { name: "@demo/desktop", description: "桌面端", dependencies: { "@demo/core": "workspace:*" } });
  await manifest("packages/core", { name: "@demo/core", description: "核心逻辑", dependencies: { "@demo/llm": "workspace:*" } });
  await manifest("packages/llm", { name: "@demo/llm", description: "模型调用" });
  await put("packages/core/src/index.ts", "export {};\n");
  await put("packages/core/src/llm/client.ts", "export {};\n");
  await put("apps/desktop/src/main.ts", "export {};\n");
  await put("docs/guide.md", "说明\n");
  await put("pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "owncoder-project-tree-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("工作区目录树探测", () => {
  it("按根 → 组目录 → 包 → 包内一层 → src 子目录展开，分组注释来自 pnpm-workspace.yaml", async () => {
    await workspaceFixture();
    const manifests = await probeWorkspacePackages(root);
    expect(manifests.root?.name).toBe("demo-root");
    expect(manifests.packages.map(({ directory }) => directory)).toEqual(["apps/desktop", "packages/core", "packages/llm"]);
    const tree = await probeDirectoryTree(root, { manifest: manifests.root, packages: manifests.packages });
    expect(tree[0]).toContain("目录树");
    expect(tree).toEqual([
      tree[0],
      ".  # 演示工作区",
      "├── apps/  # pnpm workspace 分组",
      "│   └── desktop/  # 桌面端",
      "│       ├── src/",
      "│       └── package.json",
      "├── docs/",
      "├── packages/  # pnpm workspace 分组",
      "│   ├── core/  # 核心逻辑",
      "│   │   ├── src/",
      "│   │   │   └── llm/",
      "│   │   └── package.json",
      "│   └── llm/  # 模型调用",
      "│       └── package.json",
      "├── package.json",
      "└── pnpm-workspace.yaml",
    ]);
    // src 子目录只列目录不列文件；普通目录 docs 不展开。
    expect(tree.join("\n")).not.toContain("client.ts");
    expect(tree.join("\n")).not.toContain("guide.md");
    expect(tree.join("\n")).not.toContain("待核实");
  });

  it("忽略点目录、node_modules、dist 等产物；根级包直接展开一层", async () => {
    await manifest(".", { name: "single" });
    await manifest("lib", { name: "@demo/lib", description: "库" });
    await put("lib/src/a.ts", "export {};\n");
    for (const name of ["node_modules", "dist", "build", "coverage", "release", ".git", ".owncoder"]) await put(`${name}/x.txt`, "x");
    await put(".env", "SECRET=1");
    const manifests = await probeWorkspacePackages(root);
    expect(manifests.packages.map(({ directory }) => directory)).toEqual(["lib"]);
    const lines = await probeDirectoryTree(root, { manifest: manifests.root, packages: manifests.packages });
    for (const name of ["node_modules", "dist", "build", "coverage", "release", ".git", ".owncoder", ".env"]) {
      expect(lines.slice(1).join("\n")).not.toContain(name);
    }
    const tree = lines.join("\n");
    expect(tree).toContain("├── lib/  # 库");
    expect(tree).toContain("│   ├── src/");
  });

  it("超出层配额或总行数时停止展开，并给出真实计数的省略提示", async () => {
    await manifest(".", { name: "wide" });
    for (let i = 0; i < 20; i++) await put(`dir-${String(i).padStart(2, "0")}/a.txt`, "x");
    const rootManifest = { name: "wide", dependencies: {} };
    const tree = await probeDirectoryTree(root, { manifest: rootManifest });
    expect(tree.length).toBeLessThanOrEqual(limits.maxLines + 2);
    expect(tree.at(-1)).toMatch(/^…（其余 \d+ 项未列出）$/u);
    expect(tree.filter((line) => line.includes("├── ") || line.includes("└── ")).length).toBe(limits.rootEntries);

    const small = await probeDirectoryTree(root, { maxLines: 4, manifest: rootManifest });
    expect(small.length).toBeLessThanOrEqual(6);
    expect(small.at(-1)).toMatch(/^…（其余 \d+ 项未列出）$/u);

    const rootOnly = await probeDirectoryTree(root, { maxLines: 0, manifest: rootManifest });
    expect(rootOnly.some((line) => line.startsWith("│"))).toBe(false);
    expect(rootOnly.at(-1)).toBe("…（其余 5 项未列出）");
  });

  it("description 含疑似秘密或不安全字符时省略注释，不抛错也不写占位", async () => {
    await manifest(".", { name: "root" });
    await manifest("packages/a", { name: "@demo/a", description: "token: ghp_abcdefghijklmnopqrstuvwxyz" });
    await manifest("packages/b", { name: "@demo/b", description: "正常\u0007说明" });
    await manifest("packages/c", { name: "@demo/c", description: "甲".repeat(80) });
    const manifests = await probeWorkspacePackages(root);
    const strict = (value: string) => /ghp_|token:|\u0007/u.test(value) ? undefined : value;
    const tree = (await probeDirectoryTree(root, { manifest: manifests.root, packages: manifests.packages, sanitizeNote: strict })).join("\n");
    expect(tree).toContain("├── a/\n");
    expect(tree).toContain("├── b/\n");
    expect(tree).not.toContain("ghp_");
    expect(tree).not.toContain("\u0007");
    expect(tree).toContain(`# ${"甲".repeat(limits.noteChars)}…`);
    const summary = packageSummaryEntries(manifests.packages, strict);
    expect(summary.join("\n")).not.toContain("ghp_");
    expect(summary[0]).toBe("包职责：packages/a（@demo/a）；无工作区内部依赖");
  });

  it("没有根 package.json 时不探测包，目录树仍列出根一层", async () => {
    await put("config.ts", "export {};\n");
    const manifests = await probeWorkspacePackages(root);
    expect(manifests).toEqual({ packages: [] });
    const tree = await probeDirectoryTree(root, manifests);
    expect(tree).toEqual([tree[0], ".", "└── config.ts"]);
    expect(packageSummaryEntries(manifests.packages)).toEqual([]);
  });
});

describe("目录注释来源与清洗", () => {
  it("模型注释只在路径命中树时生效，确定性注释优先，越界/重复/敏感/超长注释被丢弃或截断", async () => {
    await workspaceFixture();
    await put("scripts/run.mjs", "x");
    await put("assets/logo.svg", "x");
    const manifests = await probeWorkspacePackages(root);
    const strict = (value: string) => /ghp_|token:/u.test(value) ? undefined : value;
    const tree = (await probeDirectoryTree(root, {
      manifest: manifests.root, packages: manifests.packages, sanitizeNote: strict,
      directoryNotes: [
        { path: "docs", note: "设计文档" },
        { path: "packages/core/src/llm/", note: "模型调用封装" },
        { path: "packages/core", note: "模型编造的职责" },
        { path: "apps\\desktop\\src", note: "桌面端入口" },
        { path: "scripts", note: "甲".repeat(80) },
        { path: "assets", note: "token: ghp_abcdefghijklmnopqrstuvwxyz" },
        { path: "不存在/目录", note: "不该出现" },
        { path: "../escape", note: "越界路径" },
        { path: "docs", note: "重复路径第二条" },
      ],
    })).join("\n");
    expect(tree).toContain("├── docs/  # 设计文档");
    expect(tree).toContain("└── llm/  # 模型调用封装");
    expect(tree).toContain("├── core/  # 核心逻辑");
    expect(tree).toContain("├── src/  # 桌面端入口");
    expect(tree).toContain(`# ${"甲".repeat(limits.noteChars)}…`);
    expect(tree).toContain("├── assets/\n");
    for (const bad of ["模型编造的职责", "ghp_", "不该出现", "越界路径", "重复路径第二条"]) expect(tree).not.toContain(bad);
  });

  it("占位文案与控制字符注释整条丢弃，不写「待核实」「拟议：」", async () => {
    await manifest(".", { name: "notes" });
    for (const name of ["a", "b", "c"]) await put(`${name}/x.txt`, "x");
    const manifests = await probeWorkspacePackages(root);
    const tree = (await probeDirectoryTree(root, {
      manifest: manifests.root, packages: manifests.packages,
      directoryNotes: [{ path: "a", note: "待核实" }, { path: "b", note: "正常\u0007说明" }, { path: "c", note: "拟议：稍后补充" }],
    })).join("\n");
    for (const name of ["a", "b", "c"]) expect(tree).toContain(`├── ${name}/\n`);
    for (const bad of ["待核实", "拟议：", "\u0007"]) expect(tree).not.toContain(bad);
  });

  it("分组注释由 pnpm-workspace.yaml 决定，自定义分组名同样生效，文件缺失时无分组注释", async () => {
    await manifest(".", { name: "custom" });
    await manifest("modules/a", { name: "@demo/a" });
    await put("pnpm-workspace.yaml", "packages:\n  - 'modules/*'\n");
    const manifests = await probeWorkspacePackages(root);
    const tree = (await probeDirectoryTree(root, { manifest: manifests.root, packages: manifests.packages })).join("\n");
    expect(tree).toContain("├── modules/  # pnpm workspace 分组");
    await rm(join(root, "pnpm-workspace.yaml"));
    const plain = (await probeDirectoryTree(root, { manifest: manifests.root, packages: manifests.packages })).join("\n");
    expect(plain).toContain("├── modules/\n");
    expect(plain).not.toContain("pnpm workspace 分组");
  });

  it("忽略 tsbuildinfo 与 log 等构建产物文件", async () => {
    await manifest(".", { name: "build-root" });
    await manifest("packages/core", { name: "@demo/core" });
    await put("packages/core/tsconfig.tsbuildinfo", "{}");
    await put("packages/core/debug.log", "x");
    await put("packages/core/src/index.ts", "export {};\n");
    await put("tsconfig.tsbuildinfo", "{}");
    const manifests = await probeWorkspacePackages(root);
    const tree = (await probeDirectoryTree(root, { manifest: manifests.root, packages: manifests.packages })).join("\n");
    expect(tree).not.toContain("tsbuildinfo");
    expect(tree).not.toContain("debug.log");
    expect(tree).toContain("├── src/");
  });

  it("src 子目录超出配额时只列前 N 个并给出真实计数，且不列 src 子层文件", async () => {
    await manifest(".", { name: "deep" });
    await manifest("lib", { name: "@demo/lib" });
    for (let i = 0; i < 14; i++) await put(`lib/src/mod-${String(i).padStart(2, "0")}/index.ts`, "export {};\n");
    await put("lib/src/root.ts", "export {};\n");
    const manifests = await probeWorkspacePackages(root);
    const tree = await probeDirectoryTree(root, { manifest: manifests.root, packages: manifests.packages });
    expect(tree.join("\n")).toContain("├── mod-00/");
    expect(tree.join("\n")).not.toContain("mod-10/");
    expect(tree.join("\n")).not.toContain("root.ts");
    expect(tree.at(-1)).toBe(`…（其余 ${14 - limits.srcSubdirectories} 项未列出）`);
    expect(tree.length).toBeLessThanOrEqual(limits.maxLines + 2);
  });
});

describe("包职责与依赖方向", () => {
  it("只列工作区内部依赖，输出单向边与反向依赖禁令", async () => {
    await workspaceFixture();
    const { packages } = await probeWorkspacePackages(root);
    const entries = packageSummaryEntries(packages);
    expect(entries).toEqual([
      "包职责：apps/desktop（@demo/desktop）：桌面端；依赖：@demo/core",
      "包职责：packages/core（@demo/core）：核心逻辑；依赖：@demo/llm",
      "包职责：packages/llm（@demo/llm）：模型调用；无工作区内部依赖",
      "依赖方向：apps/desktop → packages/core；packages/core → packages/llm",
      "禁止反向依赖：被依赖的包不得 import 依赖它的包（上列边均为单向）",
    ]);
  });

  it("探测到循环依赖时输出中性事实条目，不写占位前缀", async () => {
    await manifest(".", { name: "cycle-root" });
    await manifest("packages/a", { name: "@demo/a", dependencies: { "@demo/b": "workspace:*" } });
    await manifest("packages/b", { name: "@demo/b", devDependencies: { "@demo/a": "workspace:*" } });
    const { packages } = await probeWorkspacePackages(root);
    const entries = packageSummaryEntries(packages);
    expect(entries.at(-1)).toBe("检测到循环依赖：packages/a ↔ packages/b");
    expect(entries.join("\n")).not.toContain("禁止反向依赖");
    expect(entries.join("\n")).not.toContain("冲突待确认");
    const source = ["# 项目架构文档 v2", "更新日期: 2025-01-01", "", "## 3. 完整目录 & 包说明",
      ...entries.map((entry) => `- ${entry}`), ""].join("\n");
    const snapshot = validateProjectInformation(source, "workspace");
    expect(snapshot).toMatchObject({ status: "available", omitted: false });
    if (snapshot.status !== "available") throw new Error(snapshot.reason);
    expect(snapshot.text).toContain("依赖方向：packages/a → packages/b");
    expect(snapshot.text).toContain("检测到循环依赖：packages/a ↔ packages/b");
  });
});

describe("第 3 章组装与预算降级", () => {
  const compose = (directory: readonly string[]) => ["# 项目架构文档 v2", "更新日期: 2025-01-01", "",
    "- 项目名称：wide", "- 项目类型：pnpm monorepo", "- 核心技术栈：Node.js", "- 架构风格：单包结构", "- 核心受众：开发者",
    "## 3. 完整目录 & 包说明", ...directory.map((entry) => `- ${entry}`), ""].join("\n");
  const validate = (source: string) => validateProjectInformation(source, "workspace");

  it("首选完整目录树；超出注入预算时逐级降级且速览五项齐全", async () => {
    await manifest(".", { name: "wide", packageManager: "pnpm@9.15.9" });
    for (let i = 0; i < 12; i++) {
      await manifest(`packages/p${String(i).padStart(2, "0")}`, { name: `@demo/p${i}`, description: "职责说明".repeat(12) });
      for (let j = 0; j < 8; j++) await put(`packages/p${String(i).padStart(2, "0")}/src/f${j}.ts`, "export {};\n");
    }
    const manifests = await probeWorkspacePackages(root);
    const full = await composeWorkspaceDirectorySection(root, manifests, ["仓库定位：package.json"], compose, validate);
    expect("source" in full).toBe(true);
    if (!("source" in full)) throw new Error(full.reason);
    const snapshot = validate(full.source);
    expect(snapshot).toMatchObject({ status: "available", omitted: false });
    for (const label of ["项目名称：", "项目类型：", "核心技术栈：", "架构风格：", "核心受众："]) expect(full.source).toContain(label);
    expect(full.source).toContain("├── packages/");
    expect(full.source).toContain("包职责：packages/p00（@demo/p0）");
    // 树有真实条目时不再输出与树重复的仓库定位条目。
    expect(full.source).not.toContain("仓库定位：");
    expect(full.source).not.toContain("待核实");

    // 收紧渲染预算到容不下完整树：目录树必须降级而不是让整份草稿失败。
    const fullSnapshot = validate(full.source);
    if (fullSnapshot.status !== "available") throw new Error(fullSnapshot.reason);
    const budget = Math.floor(Buffer.byteLength(fullSnapshot.text) * 0.7);
    const tight = await composeWorkspaceDirectorySection(root, manifests, ["仓库定位：package.json"], compose,
      (source) => {
        const result = validate(source);
        if (result.status !== "available") return result;
        return Buffer.byteLength(result.text) > budget ? { ...result, omitted: true } : result;
      });
    expect("source" in tight).toBe(true);
    if (!("source" in tight)) throw new Error(tight.reason);
    expect(tight.source.split("\n").length).toBeLessThan(full.source.split("\n").length);
    expect(tight.source).toContain("项目名称：wide");
    expect(validate(tight.source)).toMatchObject({ status: "available", omitted: false });
  });

  it("树探测为空（根目录无条目）时保留仓库定位兜底条目", async () => {
    const manifests = await probeWorkspacePackages(root);
    expect(manifests).toEqual({ packages: [] });
    const result = await composeWorkspaceDirectorySection(root, manifests, ["仓库定位：config.ts"], compose, validate);
    expect("source" in result).toBe(true);
    if (!("source" in result)) throw new Error(result.reason);
    expect(result.source).toContain("- 仓库定位：config.ts");
    expect(result.source).toContain("- .");
    expect(validate(result.source)).toMatchObject({ status: "available", omitted: false });
  });

  it("任何阶梯都超预算时返回原因，不产出正文", async () => {
    await manifest(".", { name: "wide" });
    const manifests = await probeWorkspacePackages(root);
    const result = await composeWorkspaceDirectorySection(root, manifests, [], compose,
      () => ({ status: "invalid-format", reason: "项目信息超过 128 行 文件预算" }));
    expect(result).toEqual({ reason: "项目信息超过 128 行 文件预算" });
  });
});

/** Maven 多模块 fixture：根 pom 声明 api/module/system 三个模块，module 依赖 api。 */
async function mavenFixture() {
  await put("pom.xml", `<project><artifactId>marking-papers</artifactId><name>MarkingPapers</name>
    <description>阅卷系统</description><packaging>pom</packaging>
    <modules><module>api</module><module>module</module><module>system</module></modules></project>`);
  await put("api/pom.xml", `<project><artifactId>paper-api</artifactId><description>接口定义</description></project>`);
  await put("api/src/main/java/com/demo/Api.java", "package com.demo;\n");
  await put("module/pom.xml", `<project><artifactId>paper-module</artifactId>
    <dependencies><dependency><groupId>com.demo</groupId><artifactId>paper-api</artifactId></dependency></dependencies></project>`);
  await put("module/src/main/java/com/demo/Module.java", "package com.demo;\n");
  await put("system/pom.xml", `<project><artifactId>paper-system</artifactId><packaging>jar</packaging></project>`);
}

describe("Maven 多模块探测", () => {
  it("解析根 pom 的 modules 与各模块 artifactId/description/Java 源码，推出兄弟模块依赖", async () => {
    await mavenFixture();
    const maven = await probeMavenModules(root);
    expect(maven.root?.artifactId).toBe("marking-papers");
    expect(maven.modules.map(({ directory }) => directory)).toEqual(["api", "module", "system"]);
    expect(maven.modules[0]).toMatchObject({ artifactId: "paper-api", description: "接口定义", hasJavaSource: true });
    expect(maven.modules[1]?.internalDependencies).toEqual(["paper-api"]);
    expect(maven.modules[2]).toMatchObject({ artifactId: "paper-system", packaging: "jar", hasJavaSource: false });
    const entries = mavenSummaryEntries(maven);
    expect(entries).toContain("包职责：api：Maven 模块（paper-api），接口定义，含 Java 源码；无兄弟模块依赖");
    expect(entries).toContain("包职责：module：Maven 模块（paper-module），含 Java 源码；依赖：paper-api");
    expect(entries).toContain("依赖方向：module → api");
    expect(entries.join("\n")).not.toContain("待核实");
  });

  it("无根 pom 或无 modules 时返回空；越界模块路径被丢弃", async () => {
    expect(await probeMavenModules(root)).toEqual({ modules: [] });
    await put("pom.xml", "<project><artifactId>empty</artifactId></project>");
    expect(await probeMavenModules(root)).toEqual({ modules: [] });
    await put("pom.xml", "<project><modules><module>../escape</module><module>ok</module></modules></project>");
    await put("ok/pom.xml", "<project><artifactId>ok</artifactId></project>");
    const maven = await probeMavenModules(root);
    expect(maven.modules.map(({ directory }) => directory)).toEqual(["ok"]);
  });

  it("无 package.json 但有 Maven 模块时，第 3 章用 Maven 包职责与目录树注释", async () => {
    await mavenFixture();
    const manifests = await probeWorkspacePackages(root);
    expect(manifests.packages).toEqual([]);
    const maven = await probeMavenModules(root);
    const compose = (directory: readonly string[]) => ["# 项目架构文档 v2", "更新日期: 2025-01-01", "",
      "## 3. 完整目录 & 包说明", ...directory.map((entry) => `- ${entry}`), ""].join("\n");
    const result = await composeWorkspaceDirectorySection(root, manifests, [], compose,
      (source) => validateProjectInformation(source, "workspace"), undefined, undefined, [], maven);
    expect("source" in result).toBe(true);
    if (!("source" in result)) throw new Error(result.reason);
    expect(result.source).toContain("├── api/  # Maven 模块（paper-api），接口定义，含 Java 源码");
    expect(result.source).toContain("包职责：module：Maven 模块（paper-module），含 Java 源码；依赖：paper-api");
    expect(result.source).toContain("依赖方向：module → api");
    expect(result.source).not.toContain("待核实");
    expect(validateProjectInformation(result.source, "workspace")).toMatchObject({ status: "available", omitted: false });
  });
});
