import type { UploadErrorCode, UploadFileInput as SharedUploadFileInput, UploadFileResult } from "../../shared/uploads";

export type UploadFileInput = Omit<SharedUploadFileInput, "requestId" | "provider">;
export type UploadResult = UploadFileResult;

export class UploadError extends Error {
  constructor(message: string, public readonly code: UploadErrorCode) {
    super(message);
    this.name = "UploadError";
  }
}

export interface UploadProvider {
  readonly id: string;
  upload(file: UploadFileInput, signal?: AbortSignal): Promise<UploadResult>;
}
