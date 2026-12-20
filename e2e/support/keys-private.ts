import { basename, join } from "node:path";
import type { Locator } from "@playwright/test";

export const privateOptions = { trace: "off", video: "off", screenshot: "off" } as const;
// Only source positions from this checkout's reviewed helpers may cross
// the protected reporter. Never export a stack, assertion or browser text.
const helperFiles = [
  "keys-owner",
  "keys-import-chat",
  "keys-quorum",
  "keys-signin",
  "keys-workspace",
  "keys-oauth",
  "keys-private",
  "approvals",
  "actors",
  "bot-tools",
  "owner-actions",
  "keychain-journey",
  "fake-cell-plugin",
  "chat",
  "ai-chat",
  "work-zone-device",
  "browser-signin",
  "sandbox",
  "superuser",
  "layout",
  "a11y",
];
function position(name: string, line: number) {
  const index = helperFiles.indexOf(name);
  return index !== -1 && Number.isSafeInteger(line) && line > 0 && line < 100000
    ? (index + 1) * 100000 + line
    : 0;
}
export function helperPosition(location: { file: string; line: number } | undefined) {
  const name = location?.file.match(/(?:^|[\\/])e2e[\\/]support[\\/]([a-z0-9-]+)\.ts$/u)?.[1];
  return location && name ? position(name, location.line) : 0;
}
export function helperStep(stack: string | undefined) {
  for (const frame of stack?.split("\n") ?? []) {
    const match = frame.match(/\be2e[\\/]support[\\/]([a-z0-9-]+)\.ts:(\d{1,5}):\d+\)?$/u);
    if (!match) continue;
    const step = position(match[1] ?? "", Number(match[2]));
    if (step) return step;
  }
  return 0;
}

export function privateStep(
  error: { location?: { file: string; line: number; column: number }; message?: string; stack?: string },
  spec: string,
) {
  const here = error.location;
  if (
    !here ||
    basename(here.file) !== spec ||
    !Number.isSafeInteger(here.line) ||
    here.line < 1 ||
    here.line > 50000
  )
    return 0;
  return here.line;
}

export const safeStems = [
  "keys-request",
  "keys-history",
  "keys-import-preview",
  "keys-warning",
  "quorum-rule",
  "quorum-progress",
  "quorum-rejected",
  "profiles-list",
  "signin-waiting",
  "signin-complete",
  "workspace-tools",
  "workspace-refused",
  "external-off",
  "external-consent",
  "external-revoked",
] as const;

export function keysEvidenceName(stem: string, project: string, theme: string) {
  if (
    !safeStems.some((s) => s === stem) ||
    !["desktop", "mobile"].includes(project) ||
    !["light", "dark"].includes(theme)
  )
    throw new Error("Unreviewed evidence state");
  return `${stem}-${project}-${theme}.png`;
}
export function validatePrivateCapture(status: {
  protectedFields: number;
  editor: boolean;
  activeFrame: boolean;
  protectedOperation: boolean;
}) {
  // Separate source positions let the numeric reporter identify the boundary
  // without exporting any browser text, selector or screenshot.
  if (status.protectedOperation) throw new Error("Private operation is active");
  if (status.protectedFields !== 0) throw new Error("Private field intersects evidence");
  if (status.editor) throw new Error("Editor intersects evidence");
  if (status.activeFrame) throw new Error("Live frame intersects evidence");
}

/** Never stringify a failure. Playwright would otherwise attach error-context.md even without a trace. */
export function sanitizePrivateFailure(error: object) {
  for (const name of Object.getOwnPropertyNames(error)) Reflect.deleteProperty(error, name);
}

/** Only an explicitly named, visible safe-state element can be cropped. Never capture a page or a free-form region. */
export async function keysEvidence(
  crop: Locator,
  stem: (typeof safeStems)[number],
  project: string,
  theme: "light" | "dark",
) {
  const dir = process.env.OCW_KEYS_EVIDENCE;
  if (!dir || process.env.OCW_KEYS_PRIVATE !== "1") throw new Error("Private evidence directory required");
  const file = keysEvidenceName(stem, project, theme);
  await crop.waitFor({ state: "visible" });
  const state = await crop.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const covers = (selector: string) =>
      Array.from(document.querySelectorAll(selector)).filter((node) => {
        const r = node.getBoundingClientRect();
        return (
          r.width > 0 &&
          r.height > 0 &&
          r.left < bounds.right &&
          r.right > bounds.left &&
          r.top < bounds.bottom &&
          r.bottom > bounds.top
        );
      }).length;
    return {
      protectedFields: covers('input[type="password"],input[type="file"],[data-private-field]'),
      editor: !!covers('textarea,[contenteditable="true"]'),
      activeFrame: !!covers("iframe,video,canvas,[data-browser-frame]"),
      protectedOperation:
        !!document.querySelector('[data-private-operation="active"]') || location.search.length > 0,
    };
  });
  validatePrivateCapture(state);
  await crop.screenshot({ path: join(dir, file), animations: "disabled", timeout: 10000 });
}

/** Every image has an explicit, reviewed component boundary. Stabilize the system theme
 * before checking layout. A hidden or horizontally clipped state fails the journey. */
export async function evidencePair(crop: Locator, stem: (typeof safeStems)[number], project: string) {
  const page = crop.page();
  const dimensions = page.viewportSize();
  if (
    dimensions?.width !== (project === "mobile" ? 390 : 1440) ||
    dimensions.height !== (project === "mobile" ? 844 : 900)
  )
    throw new Error("Unexpected evidence viewport");
  try {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.waitForFunction((theme) => document.documentElement.classList.contains(theme), colorScheme, {
        timeout: 10000,
      });
      await crop.waitFor({ state: "visible", timeout: 10000 });
      await crop.scrollIntoViewIfNeeded({ timeout: 10000 });
      const bounded = await crop.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return (
          box.width > 1 &&
          box.height > 1 &&
          box.left >= -1 &&
          box.right <= innerWidth + 1 &&
          el.scrollWidth <= el.clientWidth + 1
        );
      });
      if (!bounded) throw new Error("Cropped control overflows its container");
      await keysEvidence(crop, stem, project, colorScheme);
    }
  } finally {
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
  }
}
