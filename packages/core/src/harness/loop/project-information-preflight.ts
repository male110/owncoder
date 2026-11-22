import type { Stats } from "node:fs";
import { writeEventLog } from "@owncoder/llm";
import type { ModelRef } from "@owncoder/settings";
import { confirmProjectInformationDraft } from "../../project-information-draft.ts";
import { repairProjectInformation } from "../../project-information-repair.ts";
import {
  createProjectInformationFile,
  probeIndexedChildProjectInformation,
  probeWorkspaceProjectInformation,
  readProjectInformationVersion,
  updateProjectInformationFile,
} from "../../project-information.ts";
import type { AgentLoopOpts } from "./types.ts";

// 只识别明示的实施指令；不能确定时跳过，不用改动关键词猜测问答意图。
function requestsImplementation(input: string): boolean {
  const text = input.trim();
  if (/[?？]/u.test(text)
    || /^(?:只|仅|不要|先别|暂不|如何|怎么|为什么|是否|能否|可否|先(?:分析|讨论|设计|规划|评估|审查|检查|看看)|(?:please\s+)?(?:do not|don't|never|only|just|explain|review|analyze|discuss|plan|design|propose|how|what|why|should|could|can)\b)/iu.test(text)
    || /(?:不要|无需|暂不|先不|不需要|不允许)(?:实际|直接|现在)?(?:改|写|实现|修复|新增|创建|删除|实施|执行)|(?:no (?:code )?changes|without (?:making changes|editing|modifying|implementing)|do not (?:edit|modify|implement|change))\b/iu.test(text)
    || /^(?:请\s*)?(?:编写|写一个|创建|更新|给出).{0,50}(?:实现方案|实施方案|执行计划|技术方案)|^(?:please\s+)?(?:write|create|update|draft)\s+(?:(?:a|the)\s+)?(?:implementation\s+|technical\s+)?(?:plan|proposal)\b/iu.test(text)) return false;
  return /^(?:(?:请(?:你)?|帮我|麻烦(?:你)?|直接|现在|先)\s*)*(?:实现|修复|修正|修改|重构|新增|添加|移除|删除|替换|更新|创建|搭建|初始化|编写|写一个|接入|启用|停用|把.+(?:改成|改为|替换为))\s*\S/iu.test(text)
    || /^(?:please\s+)?(?:implement|fix|patch|refactor|add|remove|replace|update|create|build|write|rename|modify|change|initialize)\s+\S/iu.test(text);
}

function hasImplementationSteps(plan: string): boolean {
  let sectionLevel = 0;
  for (const line of plan.split(/\r?\n/u)) {
    const heading = /^(#{1,6})\s+(.+)$/u.exec(line);
    if (heading) {
      if (sectionLevel && heading[1]!.length <= sectionLevel) return false;
      if (/^(?:\d+[.)、]\s*)?(?:编号步骤|步骤|Steps)\s*[:：]?\s*$/iu.test(heading[2]!)) sectionLevel = heading[1]!.length;
    }
    if (!sectionLevel) continue;
    const step = /^\s*(?:\d+[.)、]|[（(]\d+[）)])\s*(.+)/u.exec(line)?.[1];
    if (step && requestsImplementation(step.replace(/^\*{1,2}/u, ""))) return true;
  }
  return false;
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameTimes(a: Stats, b: Stats): boolean {
  return a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

async function confirmAndPublishRepair(opts: AgentLoopOpts): Promise<void> {
  const { workspaceRoot, signal } = opts;
  const candidate = await repairProjectInformation(workspaceRoot, signal);
  if (!candidate || signal?.aborted) return;
  const preview = `原因：${candidate.reason}\n目标路径：${candidate.targetPath}\n\n${candidate.source}`;
  if (!await confirmProjectInformationDraft(opts, preview) || signal?.aborted) return;

  const { version, directory, source } = candidate;
  const current = await readProjectInformationVersion(workspaceRoot);
  if (signal?.aborted || "status" in current || current.source !== version.source
    || current.root.target !== version.root.target || !sameIdentity(current.root.info, version.root.info)
    || !sameIdentity(current.file, version.file) || !sameTimes(current.file, version.file)
    || current.file.size !== version.file.size) return;

  const probe = await probeIndexedChildProjectInformation(workspaceRoot, directory);
  if (signal?.aborted || (probe.status !== "directory-missing" && probe.status !== "child-missing")
    || probe.root.target !== version.root.target || !sameIdentity(probe.root.info, version.root.info)) return;

  if (candidate.kind === "remove-index" && probe.status === "directory-missing") {
    await updateProjectInformationFile(workspaceRoot, version, source, signal);
  } else if (candidate.kind === "create-child" && probe.status === "child-missing") {
    const { identity } = candidate.childScope;
    if (!sameIdentity(probe.identity, identity) || !sameTimes(probe.identity, identity)) return;
    await createProjectInformationFile(workspaceRoot, version.root, source, signal, candidate.childScope);
  }
}

export async function prepareTurnProjectInformation(
  opts: AgentLoopOpts,
  model: ModelRef,
  canWrite: boolean,
  plan: { requested: boolean; approved?: string },
): Promise<void> {
  if (opts.leanPipeline || opts.exploreLoop || opts.plannerLoop || opts.signal?.aborted) return;
  const effectiveInput = plan.approved ?? opts.userMessage;
  const canDraft = opts.mode === "agent" && !opts.singleSpecTask && !opts.readOnly && !opts.initialMessages && canWrite;
  const implementationRequested = () => plan.approved
    ? hasImplementationSteps(plan.approved)
    : !plan.requested && !opts.activePlan && requestsImplementation(effectiveInput);
  try {
    if (canDraft && (opts.draftProjectInformation || opts.askUser) && implementationRequested()) {
      const { status } = await probeWorkspaceProjectInformation(opts.workspaceRoot);
      if (status === "missing" && opts.draftProjectInformation && !opts.signal?.aborted) {
        const result = await opts.draftProjectInformation({ model, effectiveInput });
        if (result.status === "failed") {
          writeEventLog({ category: "stage_error", message: "项目信息未完整保存，继续使用可用资料", details: { reason: result.reason, created: result.created } });
        }
      } else if (status === "present" && opts.askUser && !opts.signal?.aborted) {
        try {
          await confirmAndPublishRepair(opts);
        } catch (error) {
          if (!opts.signal?.aborted) writeEventLog({ category: "stage_error", message: "项目信息修复失败，继续使用可用资料", details: { error: String(error) } });
        }
      }
    }
  } catch (error) {
    if (!opts.signal?.aborted) writeEventLog({ category: "stage_error", message: "项目信息起草失败，继续本轮", details: { error: String(error) } });
  }
  if (opts.signal?.aborted) return;
  try {
    opts.projectInformationSnapshot = await opts.loadProjectInformationSnapshot?.();
    const snapshot = opts.projectInformationSnapshot;
    if (snapshot && snapshot.status !== "available" && snapshot.status !== "missing") {
      writeEventLog({ category: "stage_error", message: "总项目信息不可用，省略该段", details: { reason: snapshot.reason } });
    }
  } catch (error) {
    opts.projectInformationSnapshot = undefined;
    if (!opts.signal?.aborted) writeEventLog({ category: "stage_error", message: "总项目信息读取失败，省略该段", details: { error: String(error) } });
  }
}
