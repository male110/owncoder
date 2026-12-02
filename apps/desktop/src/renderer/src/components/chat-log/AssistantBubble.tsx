import { useEffect, useState, memo } from "react";
import type { ChatTurnDto, TurnEventStatsDto } from "../../../../preload/index";
import { Markdown } from "../Markdown";
import { useI18n } from "../../i18n";
import { stripChiselPlanBlocks, stripToolCallBlocks } from "./tool-call-display";

/** 旧会话正文末尾可能残留 plan_saved 标记，渲染前剥离（不再展示任何计划 UI）。 */
const LEGACY_PLAN_MARKER = /\n*<!--plan_saved:[\s\S]*?-->\s*$/;

function AssistantBubbleImpl({
  sessionId,
  turn,
  canRegenerate,
  regenerating,
  onRegenerate,
  onOpenFile,
  workspaceRoot,
  onDelete,
}: {
  /** 会话归属由调用方给出；本组件只渲染正文。 */
  sessionId?: string;
  turn: ChatTurnDto;
  canRegenerate: boolean;
  regenerating: boolean;
  onRegenerate?: () => void;
  onOpenFile?: (path: string) => void;
  workspaceRoot?: string;
  onDelete?: (turnId: string) => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [stats, setStats] = useState<TurnEventStatsDto | null>(turn.eventStats ?? null);
  const [expandedStats, setExpandedStats] = useState(false);

  useEffect(() => {
    setStats(turn.eventStats ?? null);
    if (!turn.turnId || !sessionId) return;
    let cancelled = false;
    void window.owncoder.getTurnStats({ sessionId, turnId: turn.turnId }).then((result) => {
      if (!cancelled && result.ok) setStats(result.stats);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [sessionId, turn.eventStats, turn.turnId]);

  const displayContent = stripChiselPlanBlocks(stripToolCallBlocks(turn.content)).replace(LEGACY_PLAN_MARKER, "").trimEnd();
  const primaryFallbackReason = Object.entries(stats?.guardedReplay.byReason ?? {})
    .sort(([, left], [, right]) => right - left)[0]?.[0];
  const replaySavings = stats?.guardedReplaySavings;
  const replayHitCount = replaySavings?.hitCount ?? stats?.guardedReplay.executed ?? 0;
  const replaySavingsSummary = replaySavings?.basis === "derived_from_recorded_usage" && replaySavings.savedTokens !== null
    ? `节省 ~${replaySavings.savedTokens} token（据本轮用量推算）`
    : replaySavings?.estimatedBasis === "estimate"
      ? `节省 ~${replaySavings.estimatedSavedTokens} token（估算）`
      : "节省 token 未记录";
  const replaySavingsDetail = replaySavings?.basis === "derived_from_recorded_usage" && replaySavings.savedTokens !== null
    ? "节省量按本轮已记录的模型用量推算，非实测账单。"
    : replaySavings?.estimatedBasis === "estimate"
      ? "估算 = 各次被跳过请求的正文规模（消息转录 + 工具定义）折算 token 之和；无记录的旧事件按 512 token/次回退，非实测账单。"
      : "节省 token 未记录。";
  // pnpm dev（开发模式）保留完整统计展示；生产构建只展示精简摘要行。
  const showFullStats = import.meta.env.DEV;

  // 压缩相关信息
  const isCompressed = turn.isCompressed === true;
  const compressionRatio = turn.originalLength && turn.content.length
    ? Math.round((turn.content.length / turn.originalLength) * 100)
    : null;
  const hasImportantSnippets = turn.importantSnippets && turn.importantSnippets.length > 0;

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(displayContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore */ }
  };

  return (
    <div className={`msg assistant ${isCompressed ? "compressed" : ""}`}>
      {isCompressed && (
        <div className="compression-header">
          <div className="compression-stats">
            <strong>{t("压缩信息：")}</strong>
            {turn.compressionReason && (
              <span className="reason">{t("原因：")}{
                turn.compressionReason === 'context_limit' ? t("上下文限制") :
                turn.compressionReason === 'manual' ? t("手动压缩") :
                turn.compressionReason === 'auto' ? t("自动压缩") :
                turn.compressionReason === 'disk_save' ? t("磁盘保存") :
                turn.compressionReason === 'retained' ? t("完整保留") : turn.compressionReason
              }</span>
            )}
            {turn.originalLength && (
              <span className="ratio">{t("压缩率：{{ratio}}% ({{cur}}/{{orig}}字符)", { ratio: compressionRatio ?? 0, cur: turn.content.length, orig: turn.originalLength })}</span>
            )}
            {turn.compressedAt && (
              <span className="time">{t("时间：{{time}}", { time: new Date(turn.compressedAt).toLocaleString() })}</span>
            )}
          </div>
          {hasImportantSnippets && (
            <div className="important-snippets">
              <strong>{t("保留的重要片段：")}</strong>
              <ul>
                {turn.importantSnippets!.map((snippet, i) => (
                  <li key={`${snippet}-${i}`} title={snippet}>{snippet}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      <Markdown content={displayContent} onOpenFile={onOpenFile} workspaceRoot={workspaceRoot} />
      {stats ? (
        <div className="turn-stats">
          <button type="button" className="turn-stats-summary" onClick={() => setExpandedStats((value) => !value)} aria-expanded={expandedStats}>
            {showFullStats
              ? (stats.guardedReplay.total > 0
                ? `回放 命中${replayHitCount}次 / 回退${stats.guardedReplay.fallback}${primaryFallbackReason ? `（主要原因：${primaryFallbackReason}）` : ""} · ${replaySavingsSummary} · 迭代${stats.iterationCount} · 工具${stats.toolCalls} · 事件${stats.eventCount}`
                : `命中 ${replayHitCount} 次 · ${replaySavingsSummary} · 迭代${stats.iterationCount} · 工具${stats.toolCalls} · 事件${stats.eventCount}`)
              : `HarnessMM缓存命中${replayHitCount}次 · ${replaySavingsSummary} · 迭代${stats.iterationCount} · 工具${stats.toolCalls} · 事件${stats.eventCount}`}
          </button>
          {showFullStats ? <span className="turn-stats-unrecorded">Token/成本：未记录</span> : null}
          {expandedStats ? (
            <div className="turn-stats-detail">
              <span>事件：{stats.eventCount}</span>
              <span>回放命中：{replayHitCount} 次</span>
              <span>{replaySavingsDetail}</span>
              {Object.entries(stats.guardedReplay.byReason).map(([reason, count]) => <span key={reason}>{reason}: {count}</span>)}
              {stats.guardedReplay.items.map((item) => <span key={`${item.createdAt}-${item.iteration}`}>第{item.iteration}轮 · {item.outcome} · {item.reason}{item.toolName ? ` · ${item.toolName}` : ""}</span>)}
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="msg-actions">
        <button type="button" className="msg-action-btn" onClick={() => void onCopy()} title={t("复制")}>
          {copied ? t("已复制") : t("复制")}
        </button>
        {canRegenerate && onRegenerate ? (
          <button
            type="button"
            className="msg-action-btn"
            disabled={regenerating}
            onClick={onRegenerate}
            title={t("重新生成")}
          >
            {regenerating ? t("生成中…") : t("重新生成")}
          </button>
        ) : null}
        {turn.turnId && onDelete ? (
          confirming ? (
            <>
              <button
                type="button"
                className="msg-action-btn danger"
                onClick={() => {
                  onDelete(turn.turnId!);
                  setConfirming(false);
                }}
                title={t("确认删除")}
              >
                {t("确认删除该回复及输入？")}
              </button>
              <button
                type="button"
                className="msg-action-btn"
                onClick={() => setConfirming(false)}
              >
                {t("取消")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="msg-action-btn"
              onClick={() => setConfirming(true)}
              title={t("删除该回复及对应输入")}
            >
              {t("删除")}
            </button>
          )
        ) : null}
        {isCompressed && (
          <span className="compression-badge" title={t("已压缩内容")}>
            {t("🗜️ 压缩")}
          </span>
        )}
      </div>
    </div>
  );
}

export const AssistantBubble = memo(AssistantBubbleImpl, (prev, next) =>
  prev.sessionId === next.sessionId &&
  (prev.turn === next.turn ||
    (prev.turn.id === next.turn.id &&
      prev.turn.content === next.turn.content &&
      prev.turn.isCompressed === next.turn.isCompressed &&
      prev.turn.originalLength === next.turn.originalLength &&
      prev.turn.eventStats === next.turn.eventStats)) &&
  prev.canRegenerate === next.canRegenerate &&
  prev.regenerating === next.regenerating &&
  prev.onRegenerate === next.onRegenerate &&
  prev.onOpenFile === next.onOpenFile &&
  prev.workspaceRoot === next.workspaceRoot &&
  prev.onDelete === next.onDelete
);
