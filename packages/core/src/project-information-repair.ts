import {
  childProjectInformationPath,
  editProjectInformationIndex,
  isProjectInformationCoolingDown,
  probeIndexedChildProjectInformation,
  PROJECT_INFORMATION_FILE,
  PROJECT_INFORMATION_HEADINGS,
  PROJECT_INFORMATION_SCOPE_NOTICE,
  readProjectInformationVersion,
  recordProjectInformationFailure,
} from "./project-information.ts";
import type { ProjectInformationVersion } from "./project-information.ts";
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

function draftChildSource(directory: string, responsibility: string): string {
  // 只复用总档已确认的职责，不按技术栈猜测子项目内部结构。
  // 「完整目录 & 包说明」「分层职责（团队红线）」章节归属子档（位于概览与技术栈之后），此处无 list_dir 与分层证据，整节省略，不写占位内容。
  const name = directory.split("/").at(-1) ?? directory;
  return [`# ${name} 架构与代码生成约定`, "", PROJECT_INFORMATION_SCOPE_NOTICE, "",
    `## ${PROJECT_INFORMATION_HEADINGS.child.overview}`, "", `- ${responsibility}`, ""].join("\n");
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** 按可见索引顺序起草至多一项；仅记录失败状态，不发布档案。 */
export async function repairProjectInformation(workspaceRoot: string, signal?: AbortSignal): Promise<RepairCandidate | undefined> {
  if (signal?.aborted) return;
  const version = await readProjectInformationVersion(workspaceRoot);
  // 不修改或迁移旧 v2 总档及其索引。
  if ("status" in version || version.snapshot.legacy) return;
  for (const { id, directory, responsibility } of version.snapshot.visibleIndex) {
    if (signal?.aborted) return;
    const probe = await probeIndexedChildProjectInformation(workspaceRoot, directory);
    if (signal?.aborted) return;
    if (!("root" in probe)) continue;
    if (probe.root.target !== version.root.target || !sameIdentity(probe.root.info, version.root.info)) return;
    if (probe.status === "directory-missing") {
      const source = editProjectInformationIndex(version.source, id);
      if (!source) continue;

      return { kind: "remove-index", directory, targetPath: PROJECT_INFORMATION_FILE,
        reason: `已索引的子项目目录不存在：${directory}`, source, version };
    }

    const targetPath = childProjectInformationPath(directory);
    if (!targetPath || await isProjectInformationCoolingDown(workspaceRoot, targetPath)) continue;
    if (signal?.aborted) return;
    if (probe.status === "child-probe-failed") {
      await recordProjectInformationFailure(workspaceRoot, targetPath);
      continue;
    }
    const source = draftChildSource(directory, responsibility);

    return { kind: "create-child", directory, targetPath,
      reason: `已索引的子项目缺少子档：${directory}`, source, version, childScope: { directory, identity: probe.identity } };
  }
}
