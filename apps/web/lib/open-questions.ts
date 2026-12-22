/**
 * The approval questions this tab shows with their buttons (07.42-17). A toast that says "Your approval is needed"
 * beside the question itself only covers the page, so `NoticeToasts` stays quiet while a question is here. Ids only.
 */
const shown = new Map<string, number>();
const listeners = new Set<(approvalId: string) => void>();

export const isQuestionShown = (approvalId: string): boolean => shown.has(approvalId);

/** Says that a question is on the page; the answer takes it off again. */
export function showQuestion(approvalId: string): () => void {
  shown.set(approvalId, (shown.get(approvalId) ?? 0) + 1);
  for (const listener of listeners) listener(approvalId);
  let here = true;
  return () => {
    if (!here) return;
    here = false;
    const left = (shown.get(approvalId) ?? 1) - 1;
    if (left > 0) shown.set(approvalId, left);
    else shown.delete(approvalId);
  };
}

/** Hears of each question as it appears. */
export function onQuestionShown(listener: (approvalId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
