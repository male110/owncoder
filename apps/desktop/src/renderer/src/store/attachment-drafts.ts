export function attachmentDraftKey(root: string | null | undefined, sessionId: string | null | undefined): string {
  return JSON.stringify([root, sessionId]);
}

const listeners = new Set<(key: string) => void>();

export function onAttachmentDraftDeleted(listener: (key: string) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function deleteAttachmentDraft(root: string | null | undefined, sessionId: string) {
  const key = attachmentDraftKey(root, sessionId);
  for (const listener of listeners) listener(key);
}
