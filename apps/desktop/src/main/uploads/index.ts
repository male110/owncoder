import { workspaceIpc as ipcMain } from "../workspace-ipc";
import { UPLOAD_PROVIDER_IDS, type UploadFileInput, type UploadFileResponse } from "../../shared/uploads";
import { uguuProvider } from "./uguu";
import { UploadError, type UploadFileInput as ProviderFileInput } from "./types";

const providers = new Map([[uguuProvider.id, uguuProvider]]);
const inFlight = new Map<string, AbortController>();

export function registerUploadHandlers(): void {
  ipcMain.handle("upload:file", async (_event, input: UploadFileInput): Promise<UploadFileResponse> => {
    if (!input || typeof input.requestId !== "string" || !input.requestId ||
      typeof input.name !== "string" || !(input.data instanceof Uint8Array) ||
      !UPLOAD_PROVIDER_IDS.includes(input.provider)) {
      return { ok: false, error: { code: "invalid_file", message: "上传文件数据无效" } };
    }
    const provider = providers.get(input.provider);
    if (!provider) return { ok: false, error: { code: "service", message: `未知上传服务: ${input.provider}` } };
    const controller = new AbortController();
    inFlight.set(input.requestId, controller);
    const file: ProviderFileInput = { name: input.name, type: input.type ?? "", data: input.data };
    try {
      return { ok: true, result: await provider.upload(file, controller.signal) };
    } catch (error) {
      const uploadError = error instanceof UploadError
        ? error
        : new UploadError("上传失败，请重试", controller.signal.aborted ? "cancelled" : "service");
      return { ok: false, error: { code: uploadError.code, message: uploadError.message } };
    } finally {
      if (inFlight.get(input.requestId) === controller) inFlight.delete(input.requestId);
    }
  });
  ipcMain.on("upload:cancel", (_event, requestId: unknown) => {
    if (typeof requestId !== "string") return;
    inFlight.get(requestId)?.abort();
  });
}
