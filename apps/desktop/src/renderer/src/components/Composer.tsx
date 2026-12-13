import { memo, useCallback, useEffect, useRef, useState } from "react";
import { modelDisplayName } from "@owncoder/settings";
import { useI18n } from "../i18n";
import type { ComposerProps } from "./composer/types";
import { useComposerTextarea } from "./composer/useComposerTextarea";
import { useGroupedModels } from "./composer/useGroupedModels";
import { useAttachments } from "./composer/useAttachments";
import { attachmentDraftKey } from "../store/attachment-drafts";
import { useMention } from "./composer/useMention";
import { useContextMenu } from "./composer/useContextMenu";
import { WorkspacePicker } from "./composer/WorkspacePicker";
import { ModePicker } from "./composer/ModePicker";
import { ModelPicker } from "./composer/ModelPicker";
import { ThinkingPicker } from "./composer/ThinkingPicker";
import { ComposerInput } from "./composer/ComposerInput";

function ComposerImpl({
  mode,
  activeSessionId,
  draft,
  sending,
  modelLabel,
  availableModels,
  providers,
  thinkingEffort,

  separateStageModels,
  reactModelId,
  reactProviderId,
  reactThinkingEffort,

  workspaceName,
  workspaceRoot,
  projects,
  gitStatus,
  isEmptySession,
  pendingNewSession,
  modeMenuOpen,
  modeSwitchPending,
  onDraft,
  onSend,
  onCancel,
  onNewSession,
  onMode,
  onModeMenuOpen,
  onSelectModel,
  onOpenSettings,
  onSelectThinkingEffort,
  onSelectProject,
  onAddProject,
  onSelectReactModel,
  onSelectReactThinkingEffort,
}: ComposerProps) {
  const { t } = useI18n();
  const textareaRef = useComposerTextarea(activeSessionId, draft);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [reactMenuOpen, setReactMenuOpen] = useState(false);
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false);
  const [reactThinkingMenuOpen, setReactThinkingMenuOpen] = useState(false);
  const [projectSwitching, setProjectSwitching] = useState(false);

  // 超时保护：防止 projectSwitching 异常卡死导致 UI 永久禁用
  useEffect(() => {
    if (!projectSwitching) return;
    const timeout = setTimeout(() => {
      console.warn('[Composer] projectSwitching 超时，强制重置');
      setProjectSwitching(false);
    }, 15000);
    return () => clearTimeout(timeout);
  }, [projectSwitching]);

  const groupedModels = useGroupedModels(availableModels, providers);
  const {
    attachments,
    uploadStatus,
    retryUpload,
    onFileSelected,
    attachmentImageSrc,
    previewUrl,
    setPreviewUrl,
    removeAttachment,
    clearAttachments,
  } = useAttachments(
    availableModels,
    providers,
    attachmentDraftKey(workspaceRoot, pendingNewSession ? null : activeSessionId),
  );
  const mention = useMention(draft, onDraft, textareaRef);
  const ctx = useContextMenu(draft, onDraft, textareaRef);

  const handleSelectProject = useCallback(
    (root: string) => {
      setProjectSwitching(true);
      return onSelectProject(root)
        .catch((error) => {
          console.error('[Composer] 项目切换失败:', error);
        })
        .finally(() => {
          setProjectSwitching(false);
        });
    },
    [onSelectProject],
  );

  const reactSelectedModel =
    availableModels.find((m) => m.providerId === reactProviderId && (m.name === reactModelId || m.id === reactModelId)) ?? null;

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        console.log("[Composer] form submitted, projectSwitching=", projectSwitching, "draft=", JSON.stringify(draft));
        if (projectSwitching || uploadStatus === "uploading") return;
        if (mention.isOpen) {
          mention.insertMention(mention.mentionHits[mention.mentionIndex]!);
          return;
        }
        console.log("[Composer] calling onSend()");
        const ready = attachments.filter((item) => item.status === "success").map((item) => item.result!);
        onSend(ready);
        clearAttachments();
      }}
    >
      {(isEmptySession || pendingNewSession) ? (
        <WorkspacePicker
          workspaceName={workspaceName}
          workspaceRoot={workspaceRoot}
          projects={projects}
          gitStatus={gitStatus}
          onSelectProject={handleSelectProject}
          onAddProject={onAddProject}
        />
      ) : null}

      <ComposerInput
        draft={draft}
        onDraft={onDraft}
        mode={mode}
        disabled={projectSwitching}
        textareaRef={textareaRef}
        mention={mention}
        ctx={ctx}
        attachments={attachments}
        attachmentImageSrc={attachmentImageSrc}
        onRemoveAttachment={removeAttachment}
        onRetryUpload={retryUpload}
        onPreviewAttachment={setPreviewUrl}
        onNewSession={onNewSession}
      />

      <div className="composer-bar">
        <input ref={fileInputRef} className="composer-file-input" type="file" multiple onChange={onFileSelected} />
        <button
          type="button"
          className="upload-trigger"
          aria-label={t("上传文件")}
          title={t("上传图片或文件")}
          disabled={projectSwitching}
          onClick={() => fileInputRef.current?.click()}
        >
          ＋
        </button>

        <ModePicker
          mode={mode}
          open={modeMenuOpen}
          pending={modeSwitchPending}
          onOpenChange={onModeMenuOpen}
          onMode={onMode}
        />

        {/* 任务分解：模型 + 思考等级紧贴为一个整体，共用圆弧边框（分阶段和非分阶段都显示） */}
        <div className="model-group model-group-decomposer">
          <ModelPicker
            open={modelMenuOpen}
            onOpenChange={setModelMenuOpen}
            groupedModels={groupedModels}
            availableModels={availableModels}
            label={modelLabel}
            variant="decomposer"
            stageIndicator={separateStageModels}
            isSelected={(m) => m.providerId === availableModels[0]?.providerId && m.id === availableModels[0]?.id}
            onSelect={(m) => onSelectModel(m.id, m.providerId)}
            onOpenSettings={onOpenSettings}
          />
          <ThinkingPicker
            open={thinkingMenuOpen}
            onOpenChange={setThinkingMenuOpen}
            effort={thinkingEffort}
            onSelect={onSelectThinkingEffort}
            variant="decomposer"
            stageIndicator={separateStageModels}
          />
        </div>

        {/* 循环执行：模型 + 思考等级紧贴为一个整体，共用圆弧边框（仅分阶段模式显示）。
            窄宽度时通过容器查询落到第二行，发送/暂停按钮仍锚定第一行右侧 */}
        {separateStageModels ? (
          <div className="model-group model-group-react">
            <ModelPicker
              open={reactMenuOpen}
              onOpenChange={setReactMenuOpen}
              groupedModels={groupedModels}
              availableModels={availableModels}
              label={reactSelectedModel ? modelDisplayName(reactSelectedModel) : t("选择模型")}
              variant="react"
              initialProviderId={reactProviderId}
              isSelected={(m) => m.providerId === reactProviderId && (m.name === reactModelId || m.id === reactModelId)}
              onSelect={(m) => onSelectReactModel(m.name, m.providerId)}
              onOpenSettings={onOpenSettings}
            />
            <ThinkingPicker
              open={reactThinkingMenuOpen}
              onOpenChange={setReactThinkingMenuOpen}
              effort={reactThinkingEffort}
              onSelect={onSelectReactThinkingEffort}
              variant="react"
            />
          </div>
        ) : null}

        {/* 单一状态按钮：运行中为停止，否则为发送 */}
        <div className="composer-actions">
          <button
            type={sending ? "button" : "submit"}
            className={sending ? "send stop stop-btn" : "send"}
            disabled={!sending && (!draft.trim() || projectSwitching)}
            onClick={sending ? onCancel : undefined}
            aria-label={sending ? t("停止") : t("发送")}
            title={
              sending
                ? t("停止生成")
                : projectSwitching
                  ? t("正在切换项目，请稍候...")
                  : !draft.trim()
                    ? t("请输入消息")
                    : t("发送消息")
            }
          >
            {sending ? (
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <rect x="4" y="4" width="16" height="16" rx="2.5" fill="currentColor" />
              </svg>
            ) : (
              "↑"
            )}
          </button>
        </div>
      </div>

      {previewUrl ? (
        <div className="attachment-lightbox" role="dialog" aria-label={t("图片预览")} onClick={() => setPreviewUrl(null)}>
          <img src={previewUrl} alt={t("图片预览")} onClick={(e) => e.stopPropagation()} />
          <button type="button" className="attachment-lightbox-close" aria-label={t("关闭预览")} onClick={() => setPreviewUrl(null)}>
            ×
          </button>
        </div>
      ) : null}
    </form>
  );
}

export const Composer = memo(ComposerImpl);
