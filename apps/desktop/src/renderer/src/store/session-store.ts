/**
 * Session store — workspace, sessions, mode, plan, tasks, git.
 * This is the "server state" mirror: data that lives in the main process
 * and is fetched/synced to the renderer.
 */
import { create } from "zustand";
import type { AgentMode, WorkspaceInfo } from "@owncoder/shared";
import type { AvailableModel, Provider, ThinkingEffort } from "@owncoder/settings";
import type {
  ActivePlanMetaDto,
  ChangeFileDto,
  ChatSessionMetaDto,
  GitStatusDto,
  PlanInfoDto,
  ProjectDto,
  SpecFeatureDto,
  TaskStatusDto,
} from "../../../preload/index";

export interface SessionState {
  // Workspace
  workspace: WorkspaceInfo | null;
  projects: ProjectDto[];
  expanded: Record<string, boolean>;

  // Sessions
  sessions: ChatSessionMetaDto[];
  sessionsByProject: Record<string, ChatSessionMetaDto[]>;
  activeSessionIdByProject: Record<string, string | null>;
  activeSessionId: string | null;
  sessionTitle: string | null;

  // Mode & model
  mode: AgentMode;
  draftMode: AgentMode | null;
  creatingDraftSession: boolean;
  loadingModeSessionId: string | null;
  pendingMode: { sessionId: string; mode: AgentMode } | null;
  /** 以对象身份标记最近一次已确认的手动切换，防止旧快照覆盖它。 */
  lastModeSelection: { sessionId: string } | null;
  modelLabel: string;
  availableModels: AvailableModel[];
  providers: Provider[];
  llmConfigured: boolean;
  thinkingEffort: ThinkingEffort;

  // 执行阶段单独配置
  separateStageModels: boolean;
  reactModelId: string | null;
  reactProviderId: string | null;
  reactThinkingEffort: ThinkingEffort;

  // Plan & tasks
  /** Focused-session mirror of the approved plan path. */
  activePlanPath: string | null;
  /** Per-session approved plan path. Prevents A's approval from hiding B's plan card. */
  activePlanPathBySession: Record<string, string | null>;
  activePlanMeta: ActivePlanMetaDto | null;
  /** Per-session active plan meta cache. Keys are sessionId; values may be
   * partial (only tasks/currentTaskId) until a full plan payload arrives. */
  activePlanMetaBySession: Record<string, Partial<ActivePlanMetaDto> & { tasks: ActivePlanMetaDto["tasks"]; currentTaskId: string | null }>;

  // Changes (per-session isolation)
  changesBySession: Record<string, ChangeFileDto[]>;

  // Plans list (sidebar) — focused-session mirror
  plans: PlanInfoDto[];
  /** Per-session pending-plan list backing the plan cards. */
  plansBySession: Record<string, PlanInfoDto[]>;

  // Spec workflow (Kiro 风格 spec → design → tasks)
  /** Focused-session mirror of the spec feature under discussion. */
  currentFeature: string | null;
  /** Per-session current feature; prevents A's spec from showing in B's bar. */
  currentFeatureBySession: Record<string, string | null>;
  /** Spec features list — focused-session mirror. */
  specs: SpecFeatureDto[];
  specsBySession: Record<string, SpecFeatureDto[]>;

  // Git
  gitStatus: GitStatusDto | null;
}

export interface SessionActions {
  setWorkspace: (ws: WorkspaceInfo | null) => void;
  setProjects: (projects: ProjectDto[]) => void;
  setExpanded: (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => void;
  setSessions: (sessions: ChatSessionMetaDto[]) => void;
  setSessionsByProject: (updater: (prev: Record<string, ChatSessionMetaDto[]>) => Record<string, ChatSessionMetaDto[]>) => void;
  touchSessionUpdatedAt: (sessionId: string, updatedAt?: string) => void;
  setActiveSessionIdByProject: (projectRoot: string, id: string | null) => void;
  setActiveSessionId: (id: string | null) => void;
  setSessionTitle: (title: string | null) => void;
  setMode: (mode: AgentMode) => void;
  setModelLabel: (label: string) => void;
  setAvailableModels: (models: AvailableModel[]) => void;
  setProviders: (providers: Provider[]) => void;
  setLlmConfigured: (v: boolean) => void;
  setThinkingEffort: (effort: ThinkingEffort) => void;

  // 执行阶段单独配置
  setSeparateStageModels: (enabled: boolean) => void;
  setReactModelId: (id: string | null) => void;
  setReactProviderId: (id: string | null) => void;
  setReactThinkingEffort: (effort: ThinkingEffort) => void;
  setActivePlanPath: (path: string | null, sessionId?: string | null) => void;
  getActivePlanPathForSession: (sessionId?: string | null) => string | null;
  setActivePlanMeta: (meta: ActivePlanMetaDto | null) => void;
  patchActivePlanMeta: (tasks: ActivePlanMetaDto["tasks"], currentTaskId: string | null) => void;
  setActivePlanMetaBySession: (sessionId: string, meta: ActivePlanMetaDto | null) => void;
  patchActivePlanMetaBySession: (sessionId: string, tasks: ActivePlanMetaDto["tasks"], currentTaskId: string | null) => void;
  getActivePlanMetaForSession: (sessionId?: string | null) => ActivePlanMetaDto | null;
  setChanges: (sessionId: string, changes: ChangeFileDto[]) => void;
  getChangesForSession: (sessionId?: string | null) => ChangeFileDto[];
  setPlans: (plans: PlanInfoDto[], sessionId?: string | null) => void;
  getPlansForSession: (sessionId?: string | null) => PlanInfoDto[];
  // Spec workflow
  setCurrentFeature: (feature: string | null, sessionId?: string | null) => void;
  getCurrentFeatureForSession: (sessionId?: string | null) => string | null;
  setSpecs: (specs: SpecFeatureDto[], sessionId?: string | null) => void;
  getSpecsForSession: (sessionId?: string | null) => SpecFeatureDto[];
  setGitStatus: (status: GitStatusDto | null) => void;

  // High-level helpers used by hooks
  applyTaskStatus: (taskId: string, status: TaskStatusDto) => void;
}

const initialState: SessionState = {
  workspace: null,
  projects: [],
  expanded: {},
  sessions: [],
  sessionsByProject: {},
  activeSessionIdByProject: {},
  activeSessionId: null,
  sessionTitle: null,
  mode: "agent",
  draftMode: null,
  creatingDraftSession: false,
  loadingModeSessionId: null,
  pendingMode: null,
  lastModeSelection: null,
  modelLabel: "default",
  availableModels: [],
  providers: [],
  llmConfigured: true,
  thinkingEffort: "high",

  separateStageModels: false,
  reactModelId: null,
  reactProviderId: null,
  reactThinkingEffort: "medium",
  activePlanPath: null,
  activePlanPathBySession: {},
  activePlanMeta: null,
  activePlanMetaBySession: {},
  changesBySession: {},
  plans: [],
  plansBySession: {},
  currentFeature: null,
  currentFeatureBySession: {},
  specs: [],
  specsBySession: {},
  gitStatus: null,
};

export const useSessionStore = create<SessionState & SessionActions>()((set, get) => ({
  ...initialState,

  setWorkspace: (workspace) => set({ workspace }),
  setProjects: (projects) => set({ projects }),
  setExpanded: (updater) => set((s) => ({ expanded: updater(s.expanded) })),
  setSessions: (sessions) =>
    set((s) => ({
      sessions:
        typeof sessions === "function"
          ? (sessions as (prev: ChatSessionMetaDto[]) => ChatSessionMetaDto[])(s.sessions)
          : sessions,
    })),
  setSessionsByProject: (updater) => set((s) => ({ sessionsByProject: updater(s.sessionsByProject) })),
  touchSessionUpdatedAt: (sessionId, updatedAt = new Date().toISOString()) =>
    set((s) => {
      const sortSessions = (items: ChatSessionMetaDto[]) => [...items].sort((a, b) =>
        Number(!!b.pinned) - Number(!!a.pinned)
        || (a.pinned
          ? (b.pinnedAt || "").localeCompare(a.pinnedAt || "")
          : (b.updatedAt || "").localeCompare(a.updatedAt || "")),
      );
      const update = (items: ChatSessionMetaDto[]) => sortSessions(
        items.map((item) => item.id === sessionId ? { ...item, updatedAt } : item),
      );
      const sessionsByProject = Object.fromEntries(
        Object.entries(s.sessionsByProject).map(([root, items]) => [root, update(items)]),
      );
      return { sessions: update(s.sessions), sessionsByProject };
    }),
  setActiveSessionIdByProject: (projectRoot, activeSessionId) =>
    set((s) => ({
      activeSessionIdByProject: { ...s.activeSessionIdByProject, [projectRoot]: activeSessionId },
    })),
  setActiveSessionId: (activeSessionId) =>
    set((s) => {
      if (s.activeSessionId === activeSessionId) {
        return s.workspace?.root
          ? {
              activeSessionIdByProject: {
                ...s.activeSessionIdByProject,
                [s.workspace.root]: activeSessionId,
              },
            }
          : {};
      }
      return {
        activeSessionId,
        activeSessionIdByProject: s.workspace?.root
          ? { ...s.activeSessionIdByProject, [s.workspace.root]: activeSessionId }
          : s.activeSessionIdByProject,
        // 切换会话时只恢复该会话自己的计划路径/列表/元数据，避免 A 的已批准计划盖住 B。
        activePlanMeta: activeSessionId
          ? (() => {
              const cached = s.activePlanMetaBySession[activeSessionId];
              return cached?.path ? (cached as ActivePlanMetaDto) : null;
            })()
          : null,
        activePlanPath: activeSessionId
          ? (s.activePlanPathBySession[activeSessionId] ?? null)
          : null,
        plans: activeSessionId ? (s.plansBySession[activeSessionId] ?? []) : [],
      };
    }),
  setSessionTitle: (sessionTitle) => set({ sessionTitle }),
  setMode: (mode) => set({ mode }),
  setModelLabel: (modelLabel) => set({ modelLabel }),
  setAvailableModels: (availableModels) => set({ availableModels }),
  setProviders: (providers) => set({ providers }),
  setLlmConfigured: (llmConfigured) => set({ llmConfigured }),
  setThinkingEffort: (thinkingEffort) => set({ thinkingEffort }),

  setSeparateStageModels: (separateStageModels) => set({ separateStageModels }),
  setReactModelId: (reactModelId) => set({ reactModelId }),
  setReactProviderId: (reactProviderId) => set({ reactProviderId }),
  setReactThinkingEffort: (reactThinkingEffort) => set({ reactThinkingEffort }),
  setActivePlanPath: (path, sessionId) => {
    const sid = sessionId ?? get().activeSessionId;
    set((s) => {
      const activePlanPathBySession = sid
        ? { ...s.activePlanPathBySession, [sid]: path }
        : s.activePlanPathBySession;
      return {
        activePlanPathBySession,
        // 非焦点写入只更新该会话缓存，不覆盖当前会话的卡片。
        activePlanPath: !sid || sid === s.activeSessionId ? path : s.activePlanPath,
      };
    });
  },
  getActivePlanPathForSession: (sessionId) => {
    const s = get();
    if (sessionId) {
      if (Object.prototype.hasOwnProperty.call(s.activePlanPathBySession, sessionId)) {
        return s.activePlanPathBySession[sessionId] ?? null;
      }
      if (sessionId === s.activeSessionId) return s.activePlanPath;
      return null;
    }
    return s.activePlanPath;
  },
  setActivePlanMeta: (activePlanMeta) => {
    const activeSessionId = get().activeSessionId;
    set((s) => {
      let activePlanMetaBySession = s.activePlanMetaBySession;
      if (activeSessionId) {
        if (activePlanMeta) {
          activePlanMetaBySession = {
            ...s.activePlanMetaBySession,
            [activeSessionId]: activePlanMeta,
          };
        } else {
          const { [activeSessionId]: _removed, ...rest } = s.activePlanMetaBySession;
          activePlanMetaBySession = rest;
        }
      }
      return { activePlanMeta, activePlanMetaBySession };
    });
  },
  patchActivePlanMeta: (tasks, currentTaskId) => {
    const base = get().activePlanMeta;
    if (!base) return;
    const updated = { ...base, tasks, currentTaskId };
    const activeSessionId = get().activeSessionId;
    if (activeSessionId) {
      set((s) => ({
        activePlanMeta: updated,
        activePlanMetaBySession: {
          ...s.activePlanMetaBySession,
          [activeSessionId]: updated,
        },
      }));
    } else {
      set({ activePlanMeta: updated });
    }
  },
  setActivePlanMetaBySession: (sessionId, meta) => {
    if (!sessionId) return;
    set((s) => {
      const { [sessionId]: _removed, ...rest } = s.activePlanMetaBySession;
      const activePlanMetaBySession = meta
        ? { ...rest, [sessionId]: { ...meta } }
        : rest;
      return {
        activePlanMetaBySession,
        // 目标会话正是焦点时，同步全局字段；否则不要动别人的任务列表。
        activePlanMeta: s.activeSessionId === sessionId ? meta : s.activePlanMeta,
      };
    });
  },
  patchActivePlanMetaBySession: (sessionId, tasks, currentTaskId) => {
    if (!sessionId) return;
    set((s) => {
      const prev = s.activePlanMetaBySession[sessionId];
      const focusedMeta = sessionId === s.activeSessionId ? s.activePlanMeta : null;
      const base = prev ?? focusedMeta;
      // 没有该会话自己的计划时，绝不借用全局 path（那可能是另一个会话的）。
      if (!base) return {};
      const nextEntry = { ...base, tasks, currentTaskId };
      return {
        activePlanMetaBySession: {
          ...s.activePlanMetaBySession,
          [sessionId]: nextEntry,
        },
        activePlanMeta:
          sessionId === s.activeSessionId && s.activePlanMeta
            ? { ...s.activePlanMeta, tasks, currentTaskId }
            : s.activePlanMeta,
      };
    });
  },
  getActivePlanMetaForSession: (sessionId) => {
    const s = get();
    if (sessionId) {
      const entry = s.activePlanMetaBySession[sessionId];
      if (entry?.path) return entry as ActivePlanMetaDto;
      if (sessionId === s.activeSessionId && s.activePlanMeta?.path) {
        return s.activePlanMeta;
      }
      return null;
    }
    return s.activePlanMeta;
  },
  setChanges: (sessionId, changes) => {
    if (!sessionId) return;
    set((s) => ({
      changesBySession: { ...s.changesBySession, [sessionId]: changes },
    }));
  },
  getChangesForSession: (sessionId) => {
    const s = get();
    if (!sessionId) return [];
    return s.changesBySession[sessionId] ?? [];
  },
  setPlans: (plans, sessionId) => {
    const sid = sessionId ?? get().activeSessionId;
    set((s) => {
      const plansBySession = sid
        ? { ...s.plansBySession, [sid]: plans }
        : s.plansBySession;
      return {
        plansBySession,
        plans: !sid || sid === s.activeSessionId ? plans : s.plans,
      };
    });
  },
  getPlansForSession: (sessionId) => {
    const s = get();
    if (sessionId) {
      if (Object.prototype.hasOwnProperty.call(s.plansBySession, sessionId)) {
        return s.plansBySession[sessionId] ?? [];
      }
      if (sessionId === s.activeSessionId) return s.plans;
      return [];
    }
    return s.plans;
  },
  setCurrentFeature: (feature, sessionId) => {
    const sid = sessionId ?? get().activeSessionId;
    set((s) => {
      const currentFeatureBySession = sid
        ? { ...s.currentFeatureBySession, [sid]: feature }
        : s.currentFeatureBySession;
      return {
        currentFeatureBySession,
        currentFeature: !sid || sid === s.activeSessionId ? feature : s.currentFeature,
      };
    });
  },
  getCurrentFeatureForSession: (sessionId) => {
    const s = get();
    if (sessionId) {
      if (Object.prototype.hasOwnProperty.call(s.currentFeatureBySession, sessionId)) {
        return s.currentFeatureBySession[sessionId] ?? null;
      }
      if (sessionId === s.activeSessionId) return s.currentFeature;
      return null;
    }
    return s.currentFeature;
  },
  setSpecs: (specs, sessionId) => {
    const sid = sessionId ?? get().activeSessionId;
    set((s) => {
      const specsBySession = sid
        ? { ...s.specsBySession, [sid]: specs }
        : s.specsBySession;
      return {
        specsBySession,
        specs: !sid || sid === s.activeSessionId ? specs : s.specs,
      };
    });
  },
  getSpecsForSession: (sessionId) => {
    const s = get();
    if (sessionId) {
      if (Object.prototype.hasOwnProperty.call(s.specsBySession, sessionId)) {
        return s.specsBySession[sessionId] ?? [];
      }
      if (sessionId === s.activeSessionId) return s.specs;
      return [];
    }
    return s.specs;
  },
  setGitStatus: (gitStatus) => set({ gitStatus }),

  applyTaskStatus: (taskId, status) => {
    const meta = get().activePlanMeta;
    if (!meta) return;
    const tasks = meta.tasks.map((t) =>
      t.id === taskId ? { ...t, status } : t,
    );
    set({ activePlanMeta: { ...meta, tasks } });
  },
}));
