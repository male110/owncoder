import type { IndexClient, CodemapImpact, CodemapSearchHit } from "@owncoder/index";
import type { SystemWorkflowConfig } from "@owncoder/settings";
import type { AgentMode } from "@owncoder/shared";
import type { ChangeFile } from "../../changes.ts";
import type { FileSnapshot } from "../checkpoint.ts";

import type { McpManager } from "../../mcp/client.ts";
import type { TerminalEntry } from "../terminal.ts";
import type { MemoryManager } from "../memory.ts";
import type { UserMemoryStore } from "../../user-memories.ts";
import type { HistoryVectorStore, EmbeddingService } from "../loop/history-vector.ts";
import type { SkillContent } from "../../skills.ts";
import type { BudgetLedger } from "../budget-ledger.ts";
import type { ProjectInformationIndexEntry } from "../../project-information.ts";

/**
 * Skill loading API injected by the session orchestrator. `loadSkill`
 * resolves a skill by name (respecting the enabled/disabled list) and
 * returns its frontmatter-stripped body; null when unknown or disabled.
 */
export interface SkillsApi {
  loadSkill(name: string): Promise<SkillContent | null>;
  /** Names of all enabled skills (for tool error hints). */
  listNames(): Promise<string[]>;
}

/** Session pending-change surface shared with the UI Changes bar. */
export interface SessionChangesApi {
  getPendingChanges(): Promise<{
    checkpointId: string | null;
    files: ChangeFile[];
    expired?: boolean;
  }>;
  /** Undo exactly one pending file (same as UI single-file undo). */
  undoChange(path: string): Promise<void>;
}

/** A selectable option presented to the user in an ask_user prompt. */
export interface AskUserOption {
  label: string;
  value: string;
  description?: string;
}

/** Structured request for the ask_user tool: a question plus choices. */
export interface AskUserRequest {
  question: string;
  options: AskUserOption[];
  /** When true the user may type a free-text answer instead of picking an option. */
  allowFreeText?: boolean;
  /** Placeholder hint shown in the free-text input when allowFreeText is true. */
  placeholder?: string;
  /** 回合交付后的独立确认，不随 turn_complete 清除。 */
  afterTurn?: boolean;
  signal?: AbortSignal;
}

/** Result of a host-side browser render used by web_fetch CSR fallback. */
export interface RenderPageResult {
  /** Full document HTML after JS execution (preferred when available). */
  html?: string;
  /** Visible innerText after JS execution. */
  text?: string;
}

/**
 * Host-supplied page renderer (Electron BrowserWindow / Chromium).
 * Used by web_fetch when static HTML looks like a CSR shell.
 */
export type RenderPageFn = (
  url: string,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<RenderPageResult | null | undefined>;

/** Narrow event sink — avoids importing loop (prevents circular dependencies). */
export type ToolEventSink = (ev: {
  type: string;
  id?: string;
  prompt?: string;
  ok?: boolean;
  summary?: string;
  [key: string]: unknown;
}) => void;

export interface ToolContext {
  workspaceRoot: string;
  mode: AgentMode;
  workflow: SystemWorkflowConfig;
  /** Effective tool names after mode, feature and role filtering; nested dispatch must not widen them. */
  availableTools?: ReadonlySet<string>;
  /** 本轮主上下文实际展示的子项目索引，不从磁盘重新解析。 */
  visibleProjectInformationIndex?: readonly ProjectInformationIndexEntry[];
  projectInformationChanges?: import("../../project-information-maintenance.ts").ProjectInformationChanges;
  /** Request-scoped monotonic budget shared by nested tools and child loops. */
  budget?: BudgetLedger;
  /** Nested execution is narrower than the parent tool surface. */
  nestedToolCall?: boolean;
  /** Only the sandbox's fs compatibility helpers may use internal tools. */
  internalToolCall?: boolean;
  /** Owning chat session id; tags artifacts (e.g. plan files) for per-session scoping. */
  sessionId?: string;
  index: IndexClient;
  /** Current-workspace Codemap service supplied by the session. */
  codemap?: {
    search(query: string, limit?: number): Promise<CodemapSearchHit[]>;
    impact(nodeId: string, depth?: number): Promise<CodemapImpact>;
  };
  /** Paths successfully read this session (for read-before-write). */
  readSet: Set<string>;
  maxOutputChars: number;
  /** Separate cap for bash/type_check output (default lower than maxOutputChars). */
  bashMaxChars: number;
  /** Spec feature this turn is working on (spec → design chain). */
  currentFeature?: string;
  specRequirementsFollowup?: boolean;
  specDesignFollowup?: boolean;
  /** The document version bound to the current turn's classified intent. */
  specRequirementsRevision?: import("../loop/spec-design-intent.ts").SpecRequirementsSnapshot | null;
  specDesignGeneration?: import("../loop/spec-design-intent.ts").SpecRequirementsSnapshot | null;
  specDesignRevision?: import("../loop/spec-design-intent.ts").SpecDesignSnapshot | null;
  /** Current turn's authorization to generate tasks from this design version. */
  specTaskGeneration?: import("../loop/spec-design-intent.ts").SpecDesignSnapshot | null;
  /** Mutable file snapshots for the active turn checkpoint. */
  fileSnapshots?: FileSnapshot[];
  touchedPaths?: string[];
  /** 已落盘的文件操作；指纹是写入前或撤销后的内容，null 表示文件不存在。 */
  onFileChange?: (operation: "write" | "undo", path: string, fingerprint?: string | null) => void;
  /** Confirm dangerous bash when settings require it. */
  confirmDangerousBash?: (command: string) => Promise<boolean>;
  /** Auto-approve dangerous bash commands (settings modes.agent.autoApproveBash).
   *  When true, dangerous commands execute without user confirmation. */
  autoApproveDangerousBash?: boolean;
  /** Ask the user a question and await their answer (options or free text). */
  askUser?: (request: AskUserRequest) => Promise<string>;
  /**
   * Same-turn ask_user answers keyed by normalized question fingerprint.
   * Prevents re-prompting the UI for an identical question within one userMsg / React loop.
   */
  askUserTurnCache?: Map<string, string>;
  /**
   * Optional host browser renderer (Electron). When static HTML looks like a
   * CSR shell, web_fetch calls this to obtain post-JS DOM text/HTML.
   */
  renderPage?: RenderPageFn;
  onTerminal?: (entry: TerminalEntry) => void;
  onEvent?: ToolEventSink;

  mcp?: McpManager;
  /** Skill loading API (use_skill tool); undefined when the host did not inject one. */
  skills?: SkillsApi;
  llmApiKey?: string | null;
  signal?: AbortSignal;
  /** Memory manager for knowledge graph updates */
  memory?: MemoryManager;
  /** Global user memory store (cross-project preferences). */
  memoryStore?: UserMemoryStore;
  /** Project-scoped user memory store (current workspace only). */
  projectMemoryStore?: UserMemoryStore;
  /** Session history retrieval services, when configured by the host. */
  historyVector?: {
    embedding: EmbeddingService;
    store: HistoryVectorStore;
  };
  /**
   * Pending session file changes (checkpoint-backed), same source as the UI
   * Changes bar. Injected by SessionOrchestrator so tools can list/undo.
   */
  sessionChanges?: SessionChangesApi;

  /**
   * Dispatch a read-only research task to a subagent (Explore) running in an
   * isolated context. Injected by the turn executor; undefined when no host
   * is available. Returns the subagent's final report.
   */
  dispatchSubagent?: (request: {
    agentType: string;
    task: string;
    relevantHistory?: string;
    /** 续接既有 Explore 子代理；由 loop 侧解析，未知或非 Explore 时拒绝。 */
    continueAgentId?: string;
    /** 续接种子：既有子代理消息转录，仅由 loop 侧注入，工具层不得自行构造。 */
    initialMessages?: import("@owncoder/llm").ChatMessage[];
  }) => Promise<string>;
  /** Bounded fresh-read cache shared by the active sequential turn. */
  evidenceStore?: import("../evidence-store.ts").EvidenceStore;
  /** True inside a subagent (Explore/Planner) loop: its read_file entries are recorded with origin "subagent" so the parent replays them. */
  subagentOrigin?: boolean;
  /** Dynamic task-list updates for the active sequential ReAct turn. */
  updateTasks?: (ops: import("../../plans.ts").TaskListOps) => Promise<import("../../plans.ts").TaskListApplyOutcome>;
  /** 大 read_file 结果的摘录压缩存储；由 ReAct 循环注入，供 save_extract 登记。 */
  extractStore?: import("../loop/extract-store.ts").ExtractStore;
}

export interface ReadFileResultMetadata {
  kind: "read_file";
  /** Canonical workspace-relative path (forward slashes). */
  path: string;
  /** Actual 1-based line range returned to the model. */
  startLine: number;
  endLine: number;
  totalLines: number;
  hasMore: boolean;
  /** Offset for the next page when hasMore is true. */
  nextOffset?: number;
  /** Filesystem metadata captured when the read completed. */
  size: number;
  mtimeMs: number;
  /** Compatibility version key derived from size and mtime. */
  contentHash?: string;
  /** Optional source symbol selected by read_symbol. */
  symbol?: string;
  /** Deprecated: ranged reads are no longer character-truncated. */
  lineContentTruncated?: boolean;
  /** Evidence semantics used by task completion: source or navigation. */
  evidenceKind?: "source" | "navigation";
}

export interface ReadOutlineResultMetadata {
  kind: "read_outline";
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  hasMore: false;
  size: number;
  mtimeMs: number;
  contentHash?: string;
  outline: true;
  evidenceKind: "navigation";
}

export interface FileMutationResultMetadata {
  kind: "file_mutation";
  /** Canonical workspace-relative paths changed by the tool. */
  paths: string[];
}

export type ToolResultMetadata = ReadFileResultMetadata | ReadOutlineResultMetadata | FileMutationResultMetadata
  | {
    kind: "command_exit";
    exitCode: number;
    foreground: boolean;
  };

export interface ToolResult {
  ok: boolean;
  output: string;
  /** Structured metadata for loop control; never sent to the model directly. */
  metadata?: ToolResultMetadata;
}
