import {
  discoverProjectInformationDraftSources,
  probeIndexedChildProjectInformation,
  PROJECT_INFORMATION_FILE,
  readProjectInformationVersion,
  validateProjectInformation,
  type ProjectInformationVersion,
} from "./project-information.ts";
import type { Stats } from "node:fs";

type RepairCandidate = Readonly<{
  directory: string;
  targetPath: string;
  reason: string;
  source: string;
  version: ProjectInformationVersion;
}> & (
  | { kind: "remove-index" }
  | { kind: "create-child"; childScope: { directory: string; identity: Stats } }
);

function removeIndexEntry(source: string, id: string, date: string): string | undefined {
  // 每行保留自己的行尾；只改日期并删除对应索引行及空索引节标题。
  const lines = source.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const heading = lines.findIndex((line) => line.replace(/\r?\n$/u, "") === "## 子项目索引");
  if (heading < 0) return;
  let found = -1;
  let entries = 0;
  for (let i = heading + 1; i < lines.length && !lines[i]!.startsWith("## "); i++) {
    const line = lines[i]!;
    if (!line.startsWith("- ")) continue;
    entries++;
    if (line.slice(2).split("|", 1)[0]?.trim() === id) found = i;
  }
  if (found < 0) return;
  lines[1] = lines[1]!.replace(/\d{4}-\d{2}-\d{2}/u, date);
  return lines.filter((_, index) => index !== found && (entries !== 1 || index !== heading)).join("");
}

const childLandmarks = [
  "README.md", "src/", "lib/", "app/", "tests/", "test/", "docs/",
  "package.json", "pyproject.toml", "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts", "CMakeLists.txt",
];

function draftChildSource(facts: readonly string[], date: string): string | undefined {
  // 只保留经过目录探测核实的常见定位入口，不转述参考文件或推断用途。
  const landmarks = childLandmarks.filter((name) => facts.includes(name)).slice(0, 4);
  if (!landmarks.length) return;
  return ["# 项目架构文档 v2", `更新日期: ${date}`, "", "## 项目概述", "- 待核实",
    "## 技术栈清单", "- 待核实", "## 完整目录结构与逐目录说明",
    ...landmarks.map((entry) => `- 仓库定位：${entry}`),
    ...["分层/模块职责边界", "代码风格与命名规范", "配置与环境规范", "构建与运行命令", "开发红线禁令"]
      .flatMap((heading) => [`## ${heading}`, "- 待核实"]), ""].join("\n");
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** 按可见索引顺序起草至多一项；此处不询问用户，也不写入文件。 */
export async function repairProjectInformation(workspaceRoot: string, signal?: AbortSignal): Promise<RepairCandidate | undefined> {
  if (signal?.aborted) return;
  const version = await readProjectInformationVersion(workspaceRoot);
  if ("status" in version) return;
  const date = new Date().toISOString().slice(0, 10);
  for (const { id, directory } of version.snapshot.visibleIndex) {
    if (signal?.aborted) return;
    const probe = await probeIndexedChildProjectInformation(workspaceRoot, directory);
    if (signal?.aborted) return;
    if (probe.status !== "directory-missing" && probe.status !== "child-missing") continue;
    if (probe.root.target !== version.root.target || !sameIdentity(probe.root.info, version.root.info)) return;
    if (probe.status === "directory-missing") {
      const source = removeIndexEntry(version.source, id, date);
      if (!source) continue;
      const snapshot = validateProjectInformation(source, "workspace");
      if (snapshot.status !== "available" || snapshot.omitted || !snapshot.text) continue;
      return { kind: "remove-index", directory, targetPath: PROJECT_INFORMATION_FILE,
        reason: `已索引的子项目目录不存在：${directory}`, source, version };
    }

    const evidence = await discoverProjectInformationDraftSources(workspaceRoot, [directory]);
    if (signal?.aborted) return;
    if ("status" in evidence || evidence.root.target !== version.root.target || !sameIdentity(evidence.root.info, version.root.info)) continue;
    const child = evidence.children.find((item) => item.directory === directory);
    if (!child || !sameIdentity(child.identity, probe.identity)) continue;
    const source = draftChildSource(child.facts, date);
    if (!source) continue;
    const snapshot = validateProjectInformation(source, "child");
    if (snapshot.status !== "available" || snapshot.omitted) continue;
    const current = await probeIndexedChildProjectInformation(workspaceRoot, directory);
    if (signal?.aborted) return;
    if (current.status !== "child-missing" || current.root.target !== version.root.target
      || !sameIdentity(current.root.info, version.root.info) || !sameIdentity(current.identity, child.identity)
      || current.identity.mtimeMs !== child.identity.mtimeMs || current.identity.ctimeMs !== child.identity.ctimeMs) continue;
    return { kind: "create-child", directory, targetPath: `${directory}/${PROJECT_INFORMATION_FILE}`,
      reason: `已索引的子项目缺少子档：${directory}`, source, version, childScope: { directory, identity: child.identity } };
  }
}
