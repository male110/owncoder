/**
 * ChatLog pure data layer — transform turns into LogBlocks / ChatItems
 * and derive live status text. Kept free of React so it can be unit-tested
 * and benchmarked independently of Virtuoso rendering.
 */
import type { ChatTurnDto } from "../../../preload/index";
import type { LiveEvent } from "../store/chat-store";
import { t, type MsgId } from "../../../shared/i18n/core";

export type LogBlock =
  | { kind: "user"; turn: ChatTurnDto }
  | { kind: "assistant"; turn: ChatTurnDto }
  | { kind: "tools"; items: ChatTurnDto[] }
  | { kind: "process"; items: ChatTurnDto[] }
  | { kind: "decompose"; turn: ChatTurnDto };

export type ChatItem =
  | { kind: "block"; block: LogBlock; key: string };

const TOOL_LABELS: Record<string, MsgId> = {
  read_file: "读取文件",
  read_symbol: "读取符号",
  read_outline: "读取大纲",
  write_file: "写入文件",
  append_file: "追加文件",
  apply_patch: "应用补丁",
  search_code: "搜索代码",
  search_symbols: "搜索符号",
  graph_search: "图搜索",
  bash: "运行命令",
  repo_map: "仓库地图",
  git_status: "Git 状态",
  project_deps: "项目依赖",
  type_check: "类型检查",
  web_search: "网页搜索",
  web_fetch: "获取网页",
  semantic_diff: "语义差异",
  ask_user: "询问用户",
  save_memory: "保存记忆",
  update_memory: "更新记忆",
  forget_memory: "删除记忆",
  list_memories: "列出记忆",
  list_session_changes: "会话变更",
  undo_session_change: "撤销变更",
  lsp_go_to_definition: "跳转定义",
  lsp_find_references: "查找引用",
  lsp_hover: "悬停信息",
  lsp_diagnostics: "LSP 诊断",
  lsp_code_actions: "代码操作",
  save_experience: "保存经验",
  save_spec: "保存需求规格",
  save_design: "保存技术设计",
  list_specs: "列出 Spec",
  analyze_issue: "分析问题",
  report_blocker: "报告阻塞",
};

export function toolLabel(name?: string): string {
  if (!name) return t("工具");
  const id = TOOL_LABELS[name];
  return id ? t(id) : name;
}

/**
 * 会话面板常驻挂载、靠 display:none 切换可见性，sessionId 在单个实例上恒定，
 * 因此「重新钉底」的正确信号是 active 的 false→true 边沿，而非 sessionId 变化。
 */
export function isActivationEdge(prevActive: boolean, active: boolean): boolean {
  return active && !prevActive;
}

/** 只有目标会话的最后一条虚拟消息已渲染，且外层容器贴底，才结束初始定位。 */
export function isInitialScrollReady(
  lastRenderedIndex: number | null,
  lastItemIndex: number | null,
  atBottom: boolean,
  heightStable: boolean,
  overflow: boolean,
  attempts: number,
): boolean {
  return (lastItemIndex === null || lastRenderedIndex === lastItemIndex) &&
    atBottom && heightStable && (overflow || attempts >= 12);
}

/**
 * 面板激活时是否需要拉取首页来初始化分页游标。
 * 进行中的轮次（乐观用户行 + 流式输出）尚未落盘，SQLite 首页不含它；
 * 此时用首页覆盖 history 会把本轮输入抹掉，因此必须等轮次结束再对齐。
 */
export function shouldInitHistoryPage(
  state: {
    isActive: boolean;
    historyLength: number;
    historyBeforeSeq: number | null;
    historyHasMore: boolean;
    historyLoading: boolean;
    sending: boolean;
  },
  initedSessionId: string | null,
  sessionId: string,
): boolean {
  if (!state.isActive || state.historyLoading) return false;
  if (state.historyLength === 0) return false;
  if (state.historyBeforeSeq != null || state.historyHasMore) return false;
  if (state.sending) return false;
  return initedSessionId !== sessionId;
}

/** Status line for a tool phase (shared by ChatLog derivation). */
export function toolStatusLabel(
  phase: "running" | "done" | "error",
  name?: string,
  args?: Record<string, unknown>,
): string {
  const verb: Record<string, MsgId> = {
    read_file: "读取文件",
    read_symbol: "读取符号",
    read_outline: "读取大纲",
    write_file: "写入文件",
    append_file: "追加文件",
    apply_patch: "编辑文件",
    search_code: "搜索代码",
    search_symbols: "搜索符号",
    bash: "运行命令",
    list_specs: "列出 Spec",
    repo_map: "生成仓库地图",
    git_status: "查看 Git 状态",
    type_check: "类型检查",
    ask_user: "询问用户",
    save_memory: "保存记忆",
    lsp_diagnostics: "检查 LSP 诊断",
  };
  const label = name && verb[name] ? t(verb[name]) : toolLabel(name);
  const pathHint =
    args && typeof args === "object"
      ? (args.file_path as string) ||
        (args.filePath as string) ||
        (args.query as string) ||
        (args.pattern as string)
      : undefined;
  const tail = pathHint ? ` ${pathHint}` : "";
  if (phase === "running") return t("正在{{label}}{{tail}}…", { label, tail });
  if (phase === "error") return t("{{label}}{{tail}} 失败", { label, tail });
  return t("已{{label}}{{tail}}", { label, tail });
}

/** Data transform: ChatTurnDto[] → LogBlock[] (rounds / collapse). */
export function buildLogBlocks(
  turns: ChatTurnDto[],
  sending: boolean,
  _liveEventCount: number,
): LogBlock[] {
  const out: LogBlock[] = [];

  const rounds: ChatTurnDto[][] = [];
  for (const t of turns) {
    if (t.role === "user" || rounds.length === 0) rounds.push([]);
    rounds[rounds.length - 1]!.push(t);
  }

  const lastRoundActive = sending;

  rounds.forEach((round, ri) => {
    const active = ri === rounds.length - 1 && lastRoundActive;
    const owner = round.find((t) => t.role === "user");
    // Runtime and legacy histories may only stamp the user row.
    const withOwner = (t: ChatTurnDto): ChatTurnDto =>
      t.turnId || !owner?.turnId ? t : { ...t, turnId: owner.turnId };

    let finalIdx = -1;
    for (let i = 0; i < round.length; i++) {
      const t = round[i]!;
      if (
        t.role === "assistant" &&
        t.content.trim() &&
        !t.content.startsWith("Error:")
      ) {
        finalIdx = i;
      }
    }

    // 本轮分解快照挂在最终 assistant 行上；分解块固定排在用户输入之后、
    // 执行过程/报告之前（执行中与结束后位置一致）。
    const decomposeTurn = round.find((t) => t.taskDecomposition);
    const pushDecompose = () => {
      if (decomposeTurn) out.push({ kind: "decompose", turn: withOwner(decomposeTurn) });
    };

    if (active || finalIdx < 0) {
      for (const t of round) {
        if (t.role === "user") {
          out.push({ kind: "user", turn: withOwner(t) });
          pushDecompose();
        }
        if (t.role === "tool") {
          const last = out[out.length - 1];
          if (last?.kind === "tools") last.items.push(t);
          else out.push({ kind: "tools", items: [t] });
        }
      }
      if (!active) {
        const error = [...round].reverse().find((t) => t.role === "assistant" && t.content.startsWith("Error:"));
        if (error) out.push({ kind: "assistant", turn: withOwner(error) });
      }
      return;
    }

    const userTurn = round.find((t) => t.role === "user");
    const process: ChatTurnDto[] = [];
    const toolArgsById = new Map<string, Record<string, unknown>>();
    for (const t of round) {
      for (const part of t.parts ?? []) {
        if (part.type === "tool_use") toolArgsById.set(part.id, part.input);
      }
    }
    let finalTurn: ChatTurnDto | null = null;

    for (let i = 0; i < round.length; i++) {
      const t = round[i]!;
      if (t.role === "user") continue;
      if (t.role === "tool") {
        const toolArgs = t.id ? toolArgsById.get(t.id) : undefined;
        // 后备：如果没有从 parts 中找到，使用 turn 自带的 toolArgs（历史数据）
        const finalArgs = toolArgs ?? t.toolArgs;
        process.push(finalArgs ? { ...t, toolArgs: finalArgs } : t);
        continue;
      }
      if (t.content.startsWith("Error:") || !t.content.trim()) continue;
      if (i === finalIdx) {
        finalTurn = t;
        continue;
      }
      process.push(t);
    }

    if (userTurn) {
      out.push({ kind: "user", turn: userTurn });
      pushDecompose();
    }
    if (process.length > 0) out.push({ kind: "process", items: process });
    if (finalTurn) out.push({ kind: "assistant", turn: withOwner(finalTurn) });
  });

  return out;
}

/** State derivation: concise status label from liveStatus / liveEvents. */
export function deriveLiveStatus(
  sending: boolean,
  liveStatus: string,
  liveEvents: LiveEvent[],
): string {
  if (liveStatus) return liveStatus;
  if (!sending) return "";
  for (let i = liveEvents.length - 1; i >= 0; i--) {
    const e = liveEvents[i]!;
    if (e.kind === "tool" && e.tool.status === "running") {
      return toolStatusLabel("running", e.tool.name, e.tool.args);
    }
  }
  for (let i = liveEvents.length - 1; i >= 0; i--) {
    const e = liveEvents[i]!;
    if (e.kind === "thinking" && e.streaming) return t("思考中…");
  }
  return t("思考中…");
}

export function lastAssistantBlockIndex(blocks: LogBlock[]): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]?.kind === "assistant") return i;
  }
  return -1;
}

/** Only user turns and final assistant replies/errors enter the visible list. */
export function buildChatItems(blocks: LogBlock[]): ChatItem[] {
  const items: ChatItem[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.kind === "process") {
      const firstId = b.items[0]?.id;
      // key 不能依赖下标：加载更早消息会在列表头部插入行，下标全部左移，
      // 虚拟列表会把已有行当成新行重新渲染。优先用工具 id，其次所属轮 turnId。
      const ownerTurnId = b.items.find((item) => item.turnId)?.turnId;
      items.push({
        kind: "block",
        block: b,
        key: firstId ? `process-${firstId}` : ownerTurnId ? `process-${ownerTurnId}` : `process-${i}`,
      });
      continue;
    }
    if (b.kind !== "user" && b.kind !== "assistant" && b.kind !== "decompose") continue;
    // 同理，无 id 的行退回 turnId（durable 轮 id）而不是下标，保证 prepend 后 key 稳定。
    const key = b.turn.id ? `${b.kind}:id:${b.turn.id}` : (b.turn.turnId ? `${b.kind}-${b.turn.turnId}` : `b-${b.kind}-${b.turn.content.slice(0, 24)}`);
    items.push({ kind: "block", block: b, key });
  }
  return items;
}
