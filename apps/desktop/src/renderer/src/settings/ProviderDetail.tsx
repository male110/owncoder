import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ModelListBlocked } from "./llm-proxy";
import {
  groupModelsBySeries,
  listedModelToEntry,
  modelDisplayName,
  type ApiFormat,
  type AvailableModel,
  type ListedModel,
  type Provider,
  type SystemWorkflowConfig,
} from "@owncoder/settings";
import { useI18n } from "../i18n";
import { fuzzyMatchModel } from "./model-match";
import { ModelBrowserModal } from "./ModelBrowserModal";

export function ProviderDetail({
  provider,
  selectedModels,
  patch,
  autoOpenCatalog = false,
  onCatalogClosed,
}: {
  provider: Provider;
  selectedModels: AvailableModel[];
  patch: (fn: (d: SystemWorkflowConfig) => void) => void;
  /** 「获取并添加」刚创建本平台时为 true：挂载即打开目录弹窗展示拉取结果。 */
  autoOpenCatalog?: boolean;
  /** autoOpenCatalog 标记的消费回调；父级借此清除标记，避免重挂载再次自动弹窗。 */
  onCatalogClosed?: () => void;
}) {
  const [name, setName] = useState(provider.name);
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl);
  const [apiKey, setApiKey] = useState(provider.apiKey);
  const [apiFormat, setApiFormat] = useState<ApiFormat>(
    provider.apiFormat === "openai-chat" ||
      provider.apiFormat === "openai-responses" ||
      provider.apiFormat === "anthropic-messages"
      ? provider.apiFormat
      : "openai-chat",
  );
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [manualModelId, setManualModelId] = useState("");
  const [listMode, setListMode] = useState<"add" | "search">("add");
  const [modelSearchQuery, setModelSearchQuery] = useState("");
  // 正在行内编辑展示名的已接入模型 id（点击行进入）；null = 无编辑态。
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  // 刚复制过原始 name 的模型 id（对应按钮短暂显示 ✓）；null = 无复制反馈。
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // 「获取所有模型」拉取到的平台目录为空时的空态提示；空串 = 未拉取或拉取到条目。
  const [catalogNotice, setCatalogNotice] = useState("");
  // 「获取所有模型」结果弹窗的数据源；null = 未打开。
  // autoOpenCatalog（「获取并添加」完成）：初始即展示刚写入 provider.models 的目录。
  // 否则拉取成功后界面无任何可见变化——详情列表只显示已接入模型，目录本身不可见，
  // 用户会以为“点了没反应”。
  const [browseModels, setBrowseModels] = useState<ListedModel[] | null>(() =>
    autoOpenCatalog && (provider.models?.length ?? 0) > 0
      ? provider.models!.map((m) => ({
          id: m.id,
          name: m.name,
          ...(m.displayName ? { display_name: m.displayName } : {}),
        }))
      : null,
  );
  // 当前编辑会话是否已提交，保证同一次编辑只保存一次（blur 不重复提交）。
  const editCommittedRef = useRef(false);
  const modelListInputRef = useRef<HTMLInputElement>(null);
  // 复制反馈的恢复定时器；新复制 / 切换平台 / 卸载时清掉，避免旧定时器提前复位。
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 获取请求进行中标记：拦截同一 tick 内的重复点击，避免并发请求互相覆盖状态。
  const fetchInFlightRef = useRef(false);
  const { t: tr } = useI18n();
  const listBlocked = useContext(ModelListBlocked);

  // 上一轮记录的平台 id：目录弹窗只在「切换平台」时收起。
  // 挂载首轮不清（autoOpenCatalog 初始即打开）；同平台字段编辑不影响已拉取的目录。
  const prevProviderIdRef = useRef<string | null>(null);
  useEffect(() => {
    const providerSwitched =
      prevProviderIdRef.current !== null && prevProviderIdRef.current !== provider.id;
    prevProviderIdRef.current = provider.id;
    setName(provider.name);
    setBaseUrl(provider.baseUrl);
    setApiKey(provider.apiKey);
    setApiFormat(
      provider.apiFormat === "openai-chat" ||
        provider.apiFormat === "openai-responses" ||
        provider.apiFormat === "anthropic-messages"
        ? provider.apiFormat
        : "openai-chat",
    );
    setListMode("add");
    setModelSearchQuery("");
    setManualModelId("");
    setEditingId(null);
    setCopiedId(null);
    setFetchError("");
    setCatalogNotice("");
    if (providerSwitched) setBrowseModels(null);
    if (copyFeedbackTimerRef.current) {
      clearTimeout(copyFeedbackTimerRef.current);
      copyFeedbackTimerRef.current = null;
    }
  }, [provider.id, provider.name, provider.baseUrl, provider.apiKey, provider.apiFormat]);

  // autoOpenCatalog 标记挂载即消费：是否打开已由初始 state 定格，
  // 之后切换走再切回（重挂载）不再自动弹窗。
  useEffect(() => {
    if (autoOpenCatalog) onCatalogClosed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    modelListInputRef.current?.focus();
  }, [listMode]);

  // 卸载时清掉复制反馈定时器，避免对已卸载组件 setState。
  useEffect(() => () => {
    if (copyFeedbackTimerRef.current) clearTimeout(copyFeedbackTimerRef.current);
  }, []);

  const syncProvider = useCallback(
    (field: "name" | "baseUrl" | "apiKey" | "apiFormat", value: string) => {
      patch((d) => {
        const idx = (d.providers ?? []).findIndex((p) => p.id === provider.id);
        if (idx >= 0) {
          if (field === "apiFormat") {
            d.providers![idx]!.apiFormat = value as ApiFormat;
          } else {
            d.providers![idx]![field] = value;
          }
        }
      });
    },
    [patch, provider.id],
  );

  /** 已接入模型标识集合（弹窗中据此显示 ✓/禁用添加）。
   *  同时收录 id 与 name：name 才是发给服务端的请求标识，历史数据里存在
   *  `model_<providerId>_<raw>` 形式的 id，其 name 为裸 raw，只比 id 会漏判为已添加。 */
  const addedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const m of selectedModels) {
      if (m.providerId !== provider.id) continue;
      ids.add(m.id);
      if (m.name) ids.add(m.name);
    }
    return ids;
  }, [selectedModels, provider.id]);

  const fetchModels = useCallback(async () => {
    if (fetchInFlightRef.current) return;
    if (!baseUrl.trim()) {
      // 缺少服务地址（及密钥）时给出可见错误，而不是按钮静默禁用导致点击无反应。
      setFetchError(
        tr(apiKey.trim() ? "请先填写服务地址（Base URL）" : "请先填写服务地址（Base URL）和 API Key"),
      );
      return;
    }
    fetchInFlightRef.current = true;
    setFetching(true);
    setFetchError("");
    setCatalogNotice("");
    try {
      const result = await window.owncoder.fetchModelList(baseUrl, apiKey || undefined, apiFormat);
      if (!result.ok) {
        setFetchError(result.error ?? tr("未知错误"));
        return;
      }
      // 去重：按 id 小写归一化合并，保留首次出现的条目（含原始大小写）。
      const seen = new Set<string>();
      const listed: { id: string; name: string; display_name?: string }[] = [];
      for (const m of result.models ?? []) {
        const key = m.id.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        listed.push({ id: m.id, name: m.name || m.id, ...(m.display_name ? { display_name: m.display_name } : {}) });
      }
      // 写回目录时保留用户已自定义的展示名；请求标识 name 固定为模型 id。
      patch((d) => {
        const idx = (d.providers ?? []).findIndex((p) => p.id === provider.id);
        if (idx < 0) return;
        const previous = new Map((d.providers![idx]!.models ?? []).map((m) => [m.id.toLowerCase(), m]));
        d.providers![idx]!.models = listed.map((m) => {
          const entry = listedModelToEntry(m);
          const custom = previous.get(m.id.toLowerCase())?.displayName?.trim();
          return custom ? { ...entry, displayName: custom } : entry;
        });
      });
      if (listed.length === 0) {
        setCatalogNotice(tr("模型目录为空"));
      } else {
        setBrowseModels(listed);
      }
    } catch (e) {
      setFetchError(e instanceof Error ? e.message : String(e));
    } finally {
      fetchInFlightRef.current = false;
      setFetching(false);
    }
  }, [baseUrl, apiKey, apiFormat, provider.id, patch, tr]);

  const toggleModel = useCallback(
    (model: AvailableModel, checked: boolean) => {
      patch((d) => {
        if (checked) {
          d.selectedModels = [...(d.selectedModels ?? []), model];
        } else {
          d.selectedModels = (d.selectedModels ?? []).filter(
            (m) => m.providerId !== model.providerId || m.id !== model.id,
          );
        }
      });
    },
    [patch],
  );

  const removeProvider = useCallback(() => {
    patch((d) => {
      d.providers = (d.providers ?? []).filter((p) => p.id !== provider.id);
      d.selectedModels = (d.selectedModels ?? []).filter((m) => m.providerId !== provider.id);
    });
  }, [patch, provider.id]);

  const addManualModel = useCallback(() => {
    const raw = manualModelId.trim();
    if (!raw) return;
    patch((d) => {
      const idx = (d.providers ?? []).findIndex((p) => p.id === provider.id);
      if (idx < 0) return;
      const existing = d.providers![idx]!.models ?? [];
      // 与 addModel 一致：同时比对 name，避免与旧格式 id（model_<providerId>_<raw>）重复。
      const same = (m: { id: string; name: string }) => m.id === raw || m.name === raw;
      if (!existing.some(same)) {
        d.providers![idx]!.models = [...existing, { id: raw, name: raw }];
      }
      if ((d.selectedModels ?? []).some((s) => s.providerId === provider.id && same(s))) return;
      d.selectedModels = [...(d.selectedModels ?? []), { id: raw, name: raw, providerId: provider.id }];
    });
    setManualModelId("");
  }, [manualModelId, provider.id, patch]);

  /** 从平台目录添加为已接入模型：同 id 或同 name 已存在时不重复添加，
   *  也不覆盖既有条目的配置（含自定义展示名）。 */
  const addCatalogModel = useCallback(
    (model: { id: string; name: string; displayName?: string }) => {
      patch((d) => {
        const same = (m: { id: string; name: string }) => m.id === model.id || m.name === model.name;
        if ((d.selectedModels ?? []).some((s) => s.providerId === provider.id && same(s))) return;
        d.selectedModels = [
          ...(d.selectedModels ?? []),
          {
            id: model.id,
            name: model.name,
            providerId: provider.id,
            ...(model.displayName ? { displayName: model.displayName } : {}),
          },
        ];
      });
    },
    [patch, provider.id],
  );

  const removeModel = useCallback(
    (modelId: string) => {
      patch((d) => {
        const idx = (d.providers ?? []).findIndex((p) => p.id === provider.id);
        if (idx >= 0) {
          d.providers![idx]!.models = (d.providers![idx]!.models ?? []).filter((m) => m.id !== modelId);
        }
        d.selectedModels = (d.selectedModels ?? []).filter(
          (m) => m.providerId !== provider.id || m.id !== modelId,
        );
      });
      setEditingId((prev) => (prev === modelId ? null : prev));
    },
    [patch, provider.id],
  );

  /** 失焦自动保存展示名（唯一提交路径）：目录条目与已接入条目同步更新。 */
  const saveDisplayName = useCallback(
    (modelId: string, value: string) => {
      // 同一次编辑会话只提交一次，避免 blur 重复触发写入。
      if (editCommittedRef.current) return;
      editCommittedRef.current = true;
      const displayName = value.trim();
      // 与当前展示名（未设置时回退 name）一致即未变化，不写 patch，
      // 避免无意义的 dirty 标记与自动保存。
      const current = selectedModels.find((s) => s.providerId === provider.id && s.id === modelId);
      if (displayName === modelDisplayName(current)) {
        setEditingId(null);
        return;
      }
      patch((d) => {
        const idx = (d.providers ?? []).findIndex((p) => p.id === provider.id);
        if (idx >= 0) {
          d.providers![idx]!.models = (d.providers![idx]!.models ?? []).map((m) =>
            m.id === modelId ? (displayName ? { ...m, displayName } : { id: m.id, name: m.name }) : m,
          );
        }
        d.selectedModels = (d.selectedModels ?? []).map((m) =>
          m.providerId === provider.id && m.id === modelId
            ? displayName
              ? { ...m, displayName }
              : { id: m.id, name: m.name, providerId: m.providerId }
            : m,
        );
      });
      setEditingId(null);
    },
    [patch, provider.id, selectedModels],
  );

  /** 进入某一行的展示名编辑态；初值取展示名，未设置或为空时回退模型 name。
   *  切换行不在此显式保存：点击其他行会先触发输入框 blur，由 blur 唯一落盘。 */
  const beginEdit = useCallback(
    (modelId: string) => {
      if (editingId === modelId) return;
      const model = selectedModels.find((s) => s.providerId === provider.id && s.id === modelId);
      editCommittedRef.current = false;
      setEditingId(modelId);
      setEditingName(modelDisplayName(model));
    },
    [editingId, provider.id, selectedModels],
  );

  /** 复制模型原始 name（发给服务端的请求标识，而非展示名）；成功后按钮短暂显示 ✓。 */
  const copyModelName = useCallback(async (modelId: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      return; // 剪贴板不可用（权限 / 受限上下文）时静默忽略，与消息复制一致。
    }
    setCopiedId(modelId);
    if (copyFeedbackTimerRef.current) clearTimeout(copyFeedbackTimerRef.current);
    copyFeedbackTimerRef.current = setTimeout(() => {
      copyFeedbackTimerRef.current = null;
      setCopiedId(null);
    }, 1500);
  }, []);

  /** “已启用 N”徽标计数：按 selectedModels 条目数统计。 */
  const enabledCount = useMemo(
    () => selectedModels.filter((m) => m.providerId === provider.id).length,
    [provider.id, selectedModels],
  );

  const addedModels = useMemo(() => {
    const list = selectedModels.filter((m) => m.providerId === provider.id);
    if (listMode !== "search" || !modelSearchQuery.trim()) return list;
    const q = modelSearchQuery.trim().toLowerCase();
    return list.filter((m) => fuzzyMatchModel(modelDisplayName(m), m.id, q));
  }, [listMode, modelSearchQuery, provider.id, selectedModels]);

  /** 已接入模型按系列分组（组内按展示名排序，组间按分组名称升序）；
   *  AvailableModel 满足 groupModelsBySeries 的入参约束（id/name/displayName），无需映射。 */
  const groupedModels = useMemo(() => groupModelsBySeries(addedModels), [addedModels]);

  const enterSearchMode = useCallback(() => {
    setListMode("search");
    setModelSearchQuery("");
  }, []);

  const exitSearchMode = useCallback(() => {
    setListMode("add");
    setModelSearchQuery("");
  }, []);

  return (
    <div className="model-detail">
      <div className="model-detail-head">
        <div className="model-detail-title">
          <input
            className="model-detail-name-input"
            value={name}
            placeholder={tr("平台名称")}
            onChange={(e) => {
              setName(e.target.value);
              syncProvider("name", e.target.value);
            }}
          />
          <span className={`model-status-badge ${enabledCount > 0 ? "on" : ""}`}>
            {enabledCount > 0 ? tr("已启用 {{count}}", { count: enabledCount }) : tr("未启用")}
          </span>
        </div>
        <button type="button" className="ghost small danger" onClick={removeProvider}>
          {tr("删除")}
        </button>
      </div>

      <label className="model-detail-field">
        Base URL
        <input
          value={baseUrl}
          placeholder="https://api.example.com/v1"
          onChange={(e) => {
            setBaseUrl(e.target.value);
            syncProvider("baseUrl", e.target.value);
          }}
        />
      </label>

      <label className="model-detail-field">
        {tr("API 协议")}
        <select
          value={apiFormat}
          onChange={(e) => {
            const next = e.target.value as ApiFormat;
            setApiFormat(next);
            syncProvider("apiFormat", next);
          }}
        >
          <option value="openai-chat">OpenAI Chat Completions</option>
          <option value="openai-responses">OpenAI Responses</option>
          <option value="anthropic-messages">Anthropic Messages</option>
        </select>
        <span className="hint">{tr("协议与 Base URL 独立：自建或代理端点也可选 Anthropic Messages。")}</span>
      </label>

      <label className="model-detail-field">
        API Key
        <div className="api-key-row">
          <input
            type={showKey ? "text" : "password"}
            value={apiKey}
            placeholder={tr("sk-...（本地可留空）")}
            autoComplete="off"
            onChange={(e) => {
              setApiKey(e.target.value);
              syncProvider("apiKey", e.target.value);
            }}
          />
          <button type="button" className="ghost tiny" onClick={() => setShowKey((s) => !s)}>
            {showKey ? tr("隐藏") : tr("显示")}
          </button>
        </div>
      </label>

      <div className="model-detail-actions">
        <button
          type="button"
          className="primary small"
          disabled={listBlocked || fetching}
          onClick={() => void fetchModels()}
        >
          {fetching ? tr("获取中...") : tr("获取所有模型")}
        </button>
      </div>

      {fetchError && <p className="error-text">{fetchError}</p>}
      {catalogNotice && <p className="hint">{catalogNotice}</p>}

      <div
        className="model-detail-list"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "f" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            e.stopPropagation();
            enterSearchMode();
          } else if (e.key === "Escape" && listMode === "search") {
            e.preventDefault();
            e.stopPropagation();
            exitSearchMode();
          }
        }}
      >
        <div className="model-detail-list-head">
          {tr("已接入模型")}
          {listMode === "search" && (
            <span className="model-list-mode-hint">{tr("按 Esc 退出搜索")}</span>
          )}
        </div>
        <div className="model-manual-add">
          {listMode === "add" ? (
            <>
              <input
                ref={modelListInputRef}
                value={manualModelId}
                placeholder={tr("手动输入模型 ID，如 gpt-4o、deepseek-chat（Ctrl+F 搜索）")}
                onChange={(e) => setManualModelId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addManualModel();
                  }
                }}
              />
              <button
                type="button"
                className="ghost small"
                disabled={!manualModelId.trim()}
                onClick={addManualModel}
              >
                {tr("添加")}
              </button>
            </>
          ) : (
            <input
              ref={modelListInputRef}
              value={modelSearchQuery}
              placeholder={tr("模糊搜索模型名称或 ID…")}
              onChange={(e) => setModelSearchQuery(e.target.value)}
              aria-label={tr("搜索模型")}
            />
          )}
        </div>
        {selectedModels.filter((m) => m.providerId === provider.id).length === 0 ? (
          <p className="hint">{tr("点击「获取所有模型」浏览目录，用 + 加入已接入列表，或在上方手动输入模型 ID")}</p>
        ) : addedModels.length === 0 ? (
          <p className="hint">{tr("无匹配模型")}</p>
        ) : (
          groupedModels.map((group) => (
            <section key={group.key} className="provider-model-group">
              <header className="provider-model-group-head">
                <span className="provider-model-group-name">{group.label}</span>
                <span className="provider-model-group-count">{group.models.length}</span>
              </header>
              <ul className="provider-model-group-list">
                {group.models.map((m) => (
                  <li key={`${m.providerId} ${m.id}`} className="provider-model-group-item">
                    <div
                      className="model-detail-row"
                      onClick={() => {
                        if (editingId === m.id) return;
                        beginEdit(m.id);
                      }}
                    >
                      {/* 非 label：行内点击要进入展示名编辑，若用 label 会把点击转发给
                          checkbox 从而取消勾选（等价于移除模型）。编辑态只把名称换成
                          输入框，左侧复选框始终保留。 */}
                      <span className="model-detail-row-label">
                        <input
                          type="checkbox"
                          checked
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => toggleModel(m, e.target.checked)}
                        />
                        {editingId === m.id ? (
                          // 仅失焦保存并退出编辑：Enter/Esc 无提交或取消语义，按键不外溢到列表快捷键
                          <input
                            autoFocus
                            className="model-display-edit-input"
                            value={editingName}
                            placeholder={m.name}
                            onChange={(e) => setEditingName(e.target.value)}
                            onBlur={() => saveDisplayName(m.id, editingName)}
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => e.stopPropagation()}
                            aria-label={tr("自定义展示名")}
                          />
                        ) : (
                          <span className="model-detail-row-name">{modelDisplayName(m)}</span>
                        )}
                        {/* 有自定义展示名时主名称显示展示名，这里补显原始 name（请求标识）；
                            复制按钮紧跟其后，保证视觉上「name + 复制」相邻，而非跟在展示名后。 */}
                        {m.displayName && m.displayName !== m.name ? (
                          <span className="model-detail-row-id">{m.name}</span>
                        ) : null}
                        {/* 复制的是原始 name（请求标识），与展示名无关；点击不冒泡到行的编辑入口。 */}
                        <button
                          type="button"
                          className={`ghost tiny model-copy-btn${copiedId === m.id ? " copied" : ""}`}
                          title={copiedId === m.id ? tr("已复制") : tr("复制模型名称")}
                          aria-label={tr("复制模型名称")}
                          onClick={(e) => {
                            e.stopPropagation();
                            void copyModelName(m.id, m.name);
                          }}
                        >
                          {copiedId === m.id ? (
                            "✓"
                          ) : (
                            <svg
                              width="12"
                              height="12"
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.5"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
                              <path d="M10.5 5.5v-2A1.5 1.5 0 0 0 9 2H4A1.5 1.5 0 0 0 2.5 3.5v5A1.5 1.5 0 0 0 4 10h1.5" />
                            </svg>
                          )}
                        </button>
                      </span>
                      <span className="model-detail-row-actions">
                        <button
                          type="button"
                          className="ghost tiny danger"
                          title={tr("移除该模型")}
                          onClick={(e) => {
                            e.stopPropagation();
                            removeModel(m.id);
                          }}
                        >
                          {tr("删除")}
                        </button>
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </div>

      {browseModels && (
        <ModelBrowserModal
          providerName={name || provider.baseUrl}
          models={browseModels}
          addedIds={addedIds}
          onAdd={(m) =>
            addCatalogModel({
              id: m.id,
              name: m.name,
              ...(m.display_name ? { displayName: m.display_name } : {}),
            })
          }
          onClose={() => setBrowseModels(null)}
        />
      )}
    </div>
  );
}
