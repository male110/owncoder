import { useCallback, useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import type { AvailableModel, Provider } from "@owncoder/settings";
import type { ChatAttachmentDto } from "../../../../preload/index";
import type { AttachmentItem } from "./types";
import { UPLOAD_PROVIDER_IDS, type UploadErrorCode, type UploadFileResponse } from "../../../../shared/uploads";

import { onAttachmentDraftDeleted } from "../../store/attachment-drafts";

export interface AttachmentsApi {
  attachments: AttachmentItem[];
  /** "uploading" | "error" | "success" | "idle" —— 发送/上传按钮据此禁用。 */
  uploadStatus: "idle" | "uploading" | "error" | "success";
  previewUrl: string | null;
  setPreviewUrl: (url: string | null) => void;
  attachmentImageSrc: (item: AttachmentItem) => string | null;
  retryUpload: (item: AttachmentItem) => Promise<void>;
  onFileSelected: (e: ChangeEvent<HTMLInputElement>) => void;
  removeAttachment: (item: AttachmentItem) => void;
  clearAttachments: () => void;
}

/**
 * 图片在本地准备，发送时才交给模型；其他文件沿用原协议策略。
 */
const EMPTY_ATTACHMENTS: AttachmentItem[] = [];

export function useAttachments(availableModels: AvailableModel[], providers: Provider[], draftKey: string): AttachmentsApi {
  const [drafts, setDrafts] = useState(() => new Map<string, AttachmentItem[]>());
  const attachments = drafts.get(draftKey) ?? EMPTY_ATTACHMENTS;
  const [preview, setPreview] = useState<{ key: string; id: string } | null>(null);
  const requests = useRef(new Map<string, { requestId: string; cancelled: boolean; local: boolean }>());
  const cancelRequest = useCallback((id: string) => {
    const request = requests.current.get(id);
    if (!request) return;
    request.cancelled = true;
    if (!request.local) window.owncoder.cancelUpload(request.requestId);
    requests.current.delete(id);
  }, []);
  useEffect(() => () => {
    for (const request of requests.current.values()) {
      request.cancelled = true;
      if (!request.local) window.owncoder.cancelUpload(request.requestId);
    }
    requests.current.clear();
  }, []);
  useEffect(() => setPreview(null), [draftKey]);
  useEffect(() => onAttachmentDraftDeleted((key) => {
    setDrafts((previous) => {
      if (!previous.has(key)) return previous;
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
  }), []);

  // 上传完成时仍写回发起上传的草稿，不依赖当前焦点。
  const setAttachments = useCallback((update: (items: AttachmentItem[]) => AttachmentItem[]) => {
    setDrafts((previous) => {
      const items = update(previous.get(draftKey) ?? EMPTY_ATTACHMENTS);
      if (!items.length && !previous.has(draftKey)) return previous;
      const next = new Map(previous);
      if (items.length) next.set(draftKey, items);
      else next.delete(draftKey);
      return next;
    });
  }, [draftKey]);

  // 仅在准备成功后显示预览。
  const attachmentImageSrc = useCallback(
    (item: AttachmentItem) => (item.status === "success" && item.result?.url ? item.result.url : null),
    [],
  );

  const uploadStatus: AttachmentsApi["uploadStatus"] = attachments.some((item) => item.status === "uploading")
    ? "uploading"
    : attachments.some((item) => item.status === "error")
      ? "error"
      : attachments.length > 0
        ? "success"
        : "idle";

  const [retried] = useState(() => new WeakSet<AttachmentItem>());
  const uploadFile = useCallback(
    async (file: File, failed?: AttachmentItem) => {
      if (failed) {
        if (failed.status !== "error" || retried.has(failed)) return;
        retried.add(failed);
      }
      const pending: AttachmentItem = { id: failed?.id ?? crypto.randomUUID(), file, status: "uploading" };
      cancelRequest(pending.id);
      const image = file.type.startsWith("image/");
      const request = { requestId: crypto.randomUUID(), cancelled: false, local: image };
      requests.current.set(pending.id, request);
      setAttachments((items) => failed
        ? items.map((item) => item === failed ? pending : item)
        : [...items, pending]);
      try {
        // 获取当前选中模型的协议类型
        const currentModel = availableModels[0];
        const currentProvider = providers.find((p) => p.id === currentModel?.providerId);
        const isAnthropicProtocol = currentProvider?.apiFormat === "anthropic-messages";

        let attachment: ChatAttachmentDto;

        request.local = image || !!isAnthropicProtocol;
        if (request.local) {
          if (image && file.size > 128 * 1024 * 1024) throw new Error("图片不能超过 128 MiB");
          const bytes = new Uint8Array(await file.arrayBuffer());
          if (request.cancelled) return;
          if (image && !bytes.length) throw new Error("图片为空");
          // 每块按 3 字节对齐，避免中间产生 Base64 填充或展开超长参数。
          const chunkSize = 3 * 8192;
          const chunks: string[] = [];
          for (let i = 0; i < bytes.length; i += chunkSize) {
            chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunkSize))));
          }
          const base64 = chunks.join("");
          const dataUrl = `data:${file.type || "application/octet-stream"};base64,${base64}`;
          attachment = {
            name: file.name,
            mimeType: file.type || "application/octet-stream",
            url: dataUrl,
            size: file.size,
          };
        } else {
          // 其他文件仍交给上传服务。
          const data = new Uint8Array(await file.arrayBuffer());
          const response: UploadFileResponse = await window.owncoder.uploadFile({ requestId: request.requestId, name: file.name, type: file.type, data, provider: UPLOAD_PROVIDER_IDS[0] });
          if (!response.ok) {
            const error = new Error(response.error.message) as Error & { code?: string };
            error.code = response.error.code;
            throw error;
          }
          const result = response.result;
          attachment = {
            name: result.name || file.name,
            mimeType: file.type || "application/octet-stream",
            url: result.url,
            size: result.size,
          };
        }

        if (request.cancelled) return;
        setAttachments((items) =>
          items.map((item) => (item === pending ? { ...item, status: "success", result: attachment } : item)),
        );
      } catch (error) {
        if (request.cancelled) return;
        const structured = error as Error & { code?: string };
        setAttachments((items) =>
          items.map((item) =>
            item === pending
              ? { ...item, status: "error", error: error instanceof Error ? error.message : "上传失败，请重试", errorCode: structured.code as UploadErrorCode | undefined }
              : item,
          ),
        );
      } finally {
        if (requests.current.get(pending.id) === request) requests.current.delete(pending.id);
      }
    },
    [availableModels, providers, retried, setAttachments, cancelRequest],
  );

  const onFileSelected = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const files = [...(e.target.files ?? [])];
      e.target.value = "";
      for (const file of files) void uploadFile(file);
    },
    [uploadFile],
  );

  const removeAttachment = useCallback((item: AttachmentItem) => {
    cancelRequest(item.id);
    setAttachments((xs) => xs.filter((x) => x !== item));
  }, [cancelRequest, setAttachments]);

  const clearAttachments = useCallback(() => {
    for (const item of attachments) cancelRequest(item.id);
    setAttachments(() => []);
  }, [attachments, cancelRequest, setAttachments]);
  const selected = preview?.key === draftKey ? attachments.find((item) => item.id === preview.id) : null;
  const previewUrl = selected ? attachmentImageSrc(selected) : null;
  const setPreviewUrl = (url: string | null) => {
    const item = url && attachments.find((entry) => attachmentImageSrc(entry) === url);
    setPreview(item ? { key: draftKey, id: item.id } : null);
  };

  return {
    attachments,
    uploadStatus,
    previewUrl,
    setPreviewUrl,
    attachmentImageSrc,
    retryUpload: (item) => uploadFile(item.file, item),
    onFileSelected,
    removeAttachment,
    clearAttachments,
  };
}
