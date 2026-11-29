import { useEffect, useState } from "react";
import type { SessionEventStatsDto, TurnEventStatsDto } from "../../../preload/index";

export function SessionStatsModal({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const [stats, setStats] = useState<SessionEventStatsDto | null>(null);
  const [selected, setSelected] = useState<TurnEventStatsDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    void window.owncoder.getSessionStats({ sessionId }).then((result) => {
      if (cancelled) return;
      if (result.ok) setStats(result.stats);
      else setError(result.error);
    }).catch(() => { if (!cancelled) setError("读取会话统计失败"); });
    return () => { cancelled = true; window.removeEventListener("keydown", onKeyDown); };
  }, [onClose, sessionId]);

  const openTurn = async (turnId: string) => {
    const result = await window.owncoder.getTurnStats({ sessionId, turnId });
    if (result.ok) setSelected(result.stats);
  };

  return (
    <div className="session-stats-overlay" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="session-stats-modal" role="dialog" aria-modal="true" aria-label="会话运行数据">
        <header><h2>会话运行数据</h2><button type="button" onClick={onClose} aria-label="关闭">×</button></header>
        {error ? <p className="session-stats-error">{error}</p> : !stats ? <p>正在读取会话数据…</p> : <>
          <div className="session-stats-overview">
            <span>回合 {stats.turnCount}</span><span>事件 {stats.eventCount}</span>
            <span>回放命中 {stats.guardedReplay.executed}</span><span>回退 {stats.guardedReplay.fallback}</span>
            <span>Token/成本：未记录</span>
          </div>
          <p className="session-stats-time">{stats.firstEventAt ? `${new Date(stats.firstEventAt).toLocaleString()} 至 ${new Date(stats.lastEventAt!).toLocaleString()}` : "暂无持久化事件"}</p>
          <div className="session-stats-reasons">{Object.entries(stats.guardedReplay.byReason).map(([reason, count]) => <span key={reason}>{reason}: {count}</span>)}</div>
          <h3>回合</h3>
          <div className="session-stats-turns">{stats.turns.map((turn) => <button type="button" key={turn.turnId} onClick={() => void openTurn(turn.turnId)}><span>{turn.turnId}</span><span>事件 {turn.eventCount} · 命中 {turn.executed} · 回退 {turn.fallback}</span></button>)}</div>
          {selected ? <div className="session-stats-selected"><strong>{selected.turnId}</strong><span>迭代 {selected.iterationCount} · 工具 {selected.toolCalls} · 事件 {selected.eventCount}</span>{selected.guardedReplay.items.map((item) => <span key={`${item.createdAt}-${item.iteration}`}>第 {item.iteration} 轮 · {item.outcome} · {item.reason}</span>)}</div> : null}
        </>}
      </section>
    </div>
  );
}
