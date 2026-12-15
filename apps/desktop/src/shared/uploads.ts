export const UPLOAD_PROVIDER_IDS = ["uguu"] as const;
export type UploadProviderId = (typeof UPLOAD_PROVIDER_IDS)[number];
export type UploadErrorCode = "invalid_file" | "too_large" | "network" | "service" | "cancelled";

export interface SerializedUploadError {
  code: UploadErrorCode;
  message: string;
}

export interface UploadFileInput {
  requestId: string;
  provider: UploadProviderId;
  name: string;
  type: string;
  data: Uint8Array;
}

export interface UploadFileResult {
  url: string;
  name: string;
  size: number;
  provider: UploadProviderId;
  mimeType?: string;
}

export type UploadFileResponse =
  | { ok: true; result: UploadFileResult }
  | { ok: false; error: SerializedUploadError };
