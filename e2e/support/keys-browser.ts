import type { Page } from "@playwright/test";

/** Installed before a synthetic tab navigates. A copy attempt is counted without
 * accepting a payload or writing to the host clipboard. */
export function installCopyGuard() {
  let copied = false;
  const attempt = async () => {
    copied = true;
  };
  Object.defineProperty(window, "ocwPrivateCopyAttempted", { get: () => copied });
  Object.defineProperty(navigator, "clipboard", { value: { write: attempt, writeText: attempt } });
  addEventListener(
    "copy",
    (event) => {
      copied = true;
      event.preventDefault();
    },
    true,
  );
}

/** Evaluated in the isolated tab. Only a boolean crosses back to the reporter.
 * These profiles start empty and the application uses no DB or Cache API store. */
export async function cleanPrivateBrowser(markers: string[]) {
  if ((window as Window & { ocwPrivateCopyAttempted?: boolean }).ocwPrivateCopyAttempted !== false)
    return false;
  const stored = JSON.stringify([localStorage, sessionStorage]);
  // Use public prefixes for values never entered in the tab. The additional
  // markers below cover synthetic text already entered by the test user.
  if (/(?:ocw-test-private-|fake-kc-|(?:person|group)(?:@|%40)signin\.ocw\.test)/iu.test(stored))
    return false;
  if (markers.some((m) => !m || stored.includes(m))) return false;
  if ((await caches.keys()).length > 0 || (await indexedDB.databases()).length > 0) return false;
  return true;
}
export async function checkPrivateBrowser(page: Page, markers: string[]) {
  if (!(await page.evaluate(cleanPrivateBrowser, markers)))
    throw new Error("Private browser retained data or attempted a copy");
}
