// ADR-0162: before a required update restarts OCW by itself, it asks the app's own windows whether somebody is in the
// middle of something the restart would lose: text not sent yet, or a dictation. The script is fixed, runs in a world
// of its own and answers only yes or no; the text never leaves the page.

/** Not Electron's own worlds (0 and 999). */
const WORLD = 1_162;
const ANSWER_MS = 1_000;

export const UNSENT_WORK_SCRIPT = `(() => {
  const shown = (el) => el.getClientRects().length > 0;
  const typed = (el) => String(el.value ?? el.textContent ?? "").trim() !== "";
  const fields = document.querySelectorAll(
    'textarea:not([readonly]):not(:disabled), [contenteditable="true"], [contenteditable="plaintext-only"]',
  );
  if ([...fields].some((el) => shown(el) && typed(el))) return true;
  return document.querySelector('[data-dictation="active"]') !== null;
})()`;

export interface AskablePage {
  isDestroyed(): boolean;
  executeJavaScriptInIsolatedWorld(worldId: number, scripts: { code: string }[]): Promise<unknown>;
}

async function ask(page: AskablePage): Promise<boolean> {
  if (page.isDestroyed()) return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const silent = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ANSWER_MS);
    });
    const answer = page.executeJavaScriptInIsolatedWorld(WORLD, [{ code: UNSENT_WORK_SCRIPT }]);
    return (await Promise.race([answer, silent])) === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Whether any window holds unsent work. A page that fails or does not answer has nothing left to save. */
export async function hasUnsentWork(pages: readonly AskablePage[]): Promise<boolean> {
  return (await Promise.all(pages.map(ask))).includes(true);
}
