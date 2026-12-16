import type { ChatAttachment } from "../types.js";

export function isOpenAIImage({ mimeType, url }: ChatAttachment): boolean {
  if (!/^image\//i.test(mimeType)) return false;
  if (/^https?:\/\/[^/\s?#]+(?:[/?#]\S*)?$/i.test(url)) return true;
  const header = /^data:(image\/[\w.+-]+);base64,/i.exec(url);
  if (!header || header[1].toLowerCase() !== mimeType.toLowerCase()) return false;
  const data = url.slice(header[0].length);
  return data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data);
}

export function attachmentText({ name, mimeType, url }: ChatAttachment): string {
  const label = `[文件附件] ${name} (${mimeType || "application/octet-stream"})`;
  return /^\s*data:/i.test(url) ? label : `${label}: ${url}`;
}
