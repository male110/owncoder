import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_WORKFLOW } from "@owncoder/settings";
import { assertSessionArtifactPath, readActiveMeta, readPlanFile, sessionArtifactDir } from "./plans.ts";
import { featureDirRel, getSpecStatus, listSpecs, phaseFileName, publicPhaseRel, readFeatureState, readSpecPhase, saveSpec, saveTasks, stageForPhase, writeFeatureState } from "./specs.ts";
import { toolSaveDesign } from "./harness/tools/save-design.ts";
import { toolSaveSpec } from "./harness/tools/save-spec.ts";
import { toolSaveTasks } from "./harness/tools/save-tasks.ts";
import { executeTool } from "./harness/execute.ts";
import { buildSpecWorkflowUpdate } from "./harness/loop/document-workflow.ts";
import { prepareSpecTaskExecution } from "./session-specs.ts";
import { readSpecTaskDocument } from "./spec-task-document.ts";
import { readSpecDesignSnapshot, readSpecRequirementsSnapshot } from "./harness/loop/spec-design-intent.ts";
import { createSessionRuntime } from "./session-runtime.ts";
import type { ToolContext } from "./harness/tools/types.ts";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), "owncoder-artifacts-")); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
const context = (sessionId: string) => ({ workspaceRoot: root, sessionId, mode: "spec", workflow: BUILTIN_WORKFLOW, maxOutputChars: 10000 }) as ToolContext;
const taskList = (label: string) => `# ${label} 任务\n\n- [ ] 实施登录\n  - 依赖: 无\n  - 文件: src/login.ts\n  - 实现: 登录流程\n  - 验收: 登录成功\n  - 需求: R1`;

describe("会话产物隔离", () => {
  it("同名文档分属不同会话目录，读取严格隔离", async () => {
    await saveTasks(root, "login", taskList("A"), "a");
    await saveTasks(root, "login", taskList("B"), "b");
    const aPath = `${featureDirRel("login", "a")}/tasks.md`;
    const bPath = `${featureDirRel("login", "b")}/tasks.md`;
    expect(aPath).not.toBe(bPath);
    expect(await readPlanFile(root, aPath, "a")).toContain("# A 任务");
    await expect(readPlanFile(root, aPath, "b")).rejects.toThrow();
    await expect(readPlanFile(root, `${sessionArtifactDir("specs", "b")}/../a.md`, "b")).rejects.toThrow();
    expect(() => assertSessionArtifactPath(aPath, "b")).toThrow();
  });

  it("旧全局活动快照与无归属的 Spec 目录不会被认领", async () => {
    await fs.mkdir(join(root, ".owncoder/plans"), { recursive: true });
    await fs.writeFile(join(root, ".owncoder/plans/old.md"), "旧文档");
    await fs.writeFile(join(root, ".owncoder/plans/.active.json"), JSON.stringify({ path: ".owncoder/plans/old.md", tasks: [] }));
    expect(await readActiveMeta(root, "a")).toBeNull();
    expect(await readActiveMeta(root, "b")).toBeNull();
    await fs.mkdir(join(root, ".owncoder/specs/legacy"), { recursive: true });
    await fs.writeFile(join(root, ".owncoder/specs/legacy/requirement.md"), "旧需求");
    await fs.writeFile(join(root, ".owncoder/specs/legacy/.state.json"), JSON.stringify({ feature: "legacy", stage: "approved" }));
    expect(await listSpecs(root, "a")).toEqual([]);
    expect(await readFeatureState(root, "legacy", "a")).toBeNull();
  });

  it("需求、设计和任务仅在所属会话创建、恢复、展示和审批", async () => {
    const a = context("a"); const b = context("b");
    await saveSpec(root, "login", "# A 需求\n\nR1: WHEN 用户提交凭证 THE SYSTEM SHALL 完成登录", "a");
    await writeFeatureState(root, "login", "awaiting_spec_approval", "a");
    expect(await listSpecs(root, "b")).toEqual([]);
    expect((await getSpecStatus(root, "login", "b")).phase).toBe("empty");
    expect(await readFeatureState(root, "login", "b")).toBeNull();
    for (const phase of ["spec", "design", "tasks"] as const) {
      await expect(readSpecPhase(root, "login", phase, "b")).rejects.toThrow();
    }
    const foreignDesign = "# B 设计\n\n## 登录流程\n\n- R1: 验证凭证";
    await expect(toolSaveDesign(b, "login", foreignDesign)).rejects.toThrow(/属于另一个会话/);
    const r = createSessionRuntime("b", "spec");
    const host = { rt: () => r, sessionWorkspaceRoot: () => root, focusSessionId: () => "b", persist: vi.fn(), getState: vi.fn(), setFocusMode: vi.fn() };
    const taskPath = `${featureDirRel("login", "a")}/tasks.md`;
    await expect(prepareSpecTaskExecution(host, taskPath, "unused", "b")).rejects.toThrow(/不属于当前会话/);
    const owner = createSessionRuntime("a", "spec");
    const ownerHost = { ...host, rt: () => owner, focusSessionId: () => "a" };
    const design = "# A 设计\n\n## 登录流程\n\n- R1: 验证凭证后创建会话";
    expect((await toolSaveDesign(a, "login", design)).ok).toBe(true);
    expect(await readSpecPhase(root, "login", "design", "a")).toContain(design);
    await expect(prepareSpecTaskExecution(ownerHost, taskPath, "unused", "a")).rejects.toThrow();
    await saveTasks(root, "login", taskList("A"), "a");
    await writeFeatureState(root, "login", stageForPhase("tasks"), "a");
    expect(owner.mode).toBe("spec");
    expect(owner.activeTaskPath).toBeNull();
    expect((await listSpecs(root, "a"))[0]?.phases).toEqual(["spec", "design", "tasks"]);
    for (const phase of ["spec", "design", "tasks"] as const) {
      expect(await readSpecPhase(root, "login", phase, "a")).toContain("A");
      if (phase === "tasks") {
        await expect(readPlanFile(root, `${featureDirRel("login", "a")}/${phaseFileName(phase)}`, "b")).rejects.toThrow();
      } else {
        await expect(readSpecPhase(root, "login", phase, "b")).rejects.toThrow();
      }
    }
    expect(await fs.readFile(join(root, "docs/login-requirement.md"), "utf8")).toContain("A 需求");
    await expect(saveSpec(root, "login", "# B 需求\n\nFR1: B 登录", "b")).rejects.toThrow(/属于另一个会话/);
    expect(await listSpecs(root, "b")).toEqual([]);
    expect(await readSpecPhase(root, "login", "spec", "a")).toContain("A 需求");
    await expect(toolSaveDesign(b, "login", foreignDesign)).rejects.toThrow(/属于另一个会话/);
    expect(await readSpecPhase(root, "login", "design", "a")).toContain(design);
    expect((await readFeatureState(root, "login", "a"))?.stage).toBe("awaiting_tasks_approval");
  });

  it("任务保存不依赖评审阶段或快照，仍按会话隔离", async () => {
    const feature = "wellness-membership";
    await saveSpec(root, feature, "# 需求\n\nR1: 登录流程", "a");
    await writeFeatureState(root, feature, "spec_approved", "a");
    const specDesignGeneration = await readSpecRequirementsSnapshot(root, feature, "a");
    expect((await toolSaveDesign({ ...context("a"), specDesignGeneration }, feature, "# A 设计\n\nR1: 登录流程")).ok).toBe(true);
    const snapshot = await readSpecDesignSnapshot(root, feature, "a");
    expect(snapshot).not.toBeNull();
    const path = `${featureDirRel(feature, "a")}/tasks.md`;
    const content = taskList("A");
    const bypass = await executeTool(context("a"), {
      id: "write-tasks", name: "write_file", arguments: { file_path: path, content }, rawArguments: "{}",
    });
    expect(bypass).toMatchObject({ ok: false, output: expect.stringContaining("matching save tool") });
    await expect(readSpecPhase(root, feature, "tasks", "a")).rejects.toThrow();

    await fs.appendFile(join(root, publicPhaseRel(feature, "design")), "\nUpdate design.\n");
    // save_tasks 工具：落盘 tasks.md 并写入 awaiting_tasks_approval，预览才能显示 执行/全部执行。
    expect((await toolSaveTasks(context("a"), feature, taskList("A"))).ok).toBe(true);
    expect((await readFeatureState(root, feature, "a"))?.stage).toBe("awaiting_tasks_approval");
    expect(await readSpecTaskDocument(root, path, "a", null)).toMatchObject({ path, approvedAt: null });
    // .state.json 缺失或会话不一致时仍返回待批准文档，否则渲染层拿不到 specTaskDocument、执行按钮不出现。
    await fs.rm(join(root, featureDirRel(feature, "a"), ".state.json"));
    expect(await readSpecTaskDocument(root, path, "a", null)).toMatchObject({ path, approvedAt: null, tasks: expect.arrayContaining([expect.objectContaining({ status: "pending" })]) });
    await fs.writeFile(join(root, featureDirRel(feature, "a"), ".state.json"), JSON.stringify({ sessionId: "stale", feature, stage: "approved", updatedAt: "" }));
    expect(await readSpecTaskDocument(root, path, "a", null)).toMatchObject({ path, approvedAt: null });
    // 明确处于需求/设计评审阶段时才拦截。
    await writeFeatureState(root, feature, "awaiting_design_approval", "a");
    expect(await readSpecTaskDocument(root, path, "a", null)).toBeNull();
    await saveTasks(root, "other", taskList("Other"), "a");
    await expect(readSpecPhase(root, feature, "tasks", "b")).rejects.toThrow();
    await saveTasks(root, feature, taskList("B"), "b");
    expect(await readSpecPhase(root, feature, "tasks", "a")).toContain("# A 任务");
    expect(await readSpecPhase(root, feature, "tasks", "b")).toContain("# B 任务");
  });

  it("会话目录之外、以 tasks.md 结尾的文档按待批准清单展示，其它文档不识别", async () => {
    const path = "docs/codex-plus-ai-coding-tool-tasks.md";
    await fs.mkdir(join(root, "docs"), { recursive: true });
    await fs.writeFile(join(root, path), taskList("外部"));
    const document = await readSpecTaskDocument(root, path, "a", null);
    expect(document).not.toBeNull();
    expect(document?.tasks.length).toBeGreaterThan(0);
    expect(document?.tasks.every((task) => task.status === "pending")).toBe(true);
    // 文件不存在、越出工作区或文件名不以 tasks.md 结尾时都视为没有任务清单。
    expect(await readSpecTaskDocument(root, "docs/missing-tasks.md", "a", null)).toBeNull();
    expect(await readSpecTaskDocument(root, "docs/design.md", "a", null)).toBeNull();
    await fs.writeFile(join(root, "docs/design.md"), "# 设计");
    expect(await readSpecTaskDocument(root, "docs/design.md", "a", null)).toBeNull();
    // 路径不参与判定：其它会话目录下的 tasks.md 同样识别（只读展示），design.md 仍不识别。
    const foreign = `${sessionArtifactDir("specs", "b")}/login/tasks.md`;
    await saveTasks(root, "login", taskList("B"), "b");
    expect(await readSpecTaskDocument(root, foreign, "a", null)).toMatchObject({ path: foreign, approvedAt: null });
    expect(await readSpecTaskDocument(root, `${sessionArtifactDir("specs", "b")}/login/design.md`, "a", null)).toBeNull();
  });

  it("两个保存工具在写开关关闭时仍接受空正文", async () => {
    const ctx = context("a");
    ctx.workflow = {
      ...BUILTIN_WORKFLOW,
      modes: { ...BUILTIN_WORKFLOW.modes, spec: { ...BUILTIN_WORKFLOW.modes.spec, allowSpecFiles: false } },
    };
    for (const save of [toolSaveDesign, toolSaveSpec]) {
      expect((await save(ctx, "draft", "")).ok).toBe(true);
    }
  });

  it("Spec 当前阶段缓存不能继承外国会话的文档历史", () => {
    const aPath = publicPhaseRel("login", "spec");
    const bPath = publicPhaseRel("login", "spec");
    const a = buildSpecWorkflowUpdate({ feature: "login", path: aPath, phase: "spec" }, null, "a");
    const b = buildSpecWorkflowUpdate({ feature: "login", path: bPath, phase: "spec" }, a, "b");
    expect(b.sessionId).toBe("b");
    expect(b.allDocuments).toEqual([bPath]);
    expect(b.documents?.map((doc) => doc.path)).toEqual([bPath]);
    const resumed = buildSpecWorkflowUpdate({ feature: "login", path: `${featureDirRel("login", "a")}/design.md`, phase: "design" }, a, "a");
    expect(resumed.allDocuments).toContain(aPath);
  });

  it("通用工具读取和嵌套工具不能绕过外国文档路径", async () => {
    await saveTasks(root, "foreign-doc", taskList("A"), "a");
    const aPath = `${featureDirRel("foreign-doc", "a")}/tasks.md`;
    for (const name of ["read_file", "write_file", "read_outline"]) {
      const result = await executeTool(context("b"), { id: name, name, arguments: { file_path: aPath, content: "伪造" }, rawArguments: "{}" });
      expect(result.ok).toBe(false);
    }
    expect(await readPlanFile(root, aPath, "a")).toContain("# A 任务");
  });
});
