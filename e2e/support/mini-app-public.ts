import { expect, type Page } from "@playwright/test";
import {
  contactExample,
  inspectionExample,
  sampleVisit,
} from "../../packages/contracts/src/mini-app-examples";
import { MINI_APP_ACTION_PATH, MINI_APP_PUBLIC_PATH } from "../../packages/contracts/src/mini-app-origin";
import { MiniAppPublicResponse } from "../../packages/contracts/src/mini-app-public";
import { MiniAppLinkReveal } from "../../packages/contracts/src/mini-app-sharing";
import { BASE_URL } from "./actors";
import { appClient } from "./mini-app-client";
import { showReview, vote } from "./mini-app-reviews";
import { type AppWorkspace, appPath, publishFor, requestReview } from "./mini-apps";

export function publicOrigin() {
  const origin = process.env.OCW_APP_PUBLIC_ORIGIN;
  if (!origin || origin !== "http://public.localhost:" + process.env.OCW_E2E_API_PORT)
    throw new Error("Expected an isolated public host.");
  return origin;
}

export async function publicTab(w: AppWorkspace, appId: string) {
  const page = w.admin.page;
  await page.goto(BASE_URL + "/mini-apps/" + appId);
  await page.getByRole("button", { name: "Manage access", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Manage access" });
  await dialog.getByRole("tab", { name: "Public", exact: true }).click();
  return dialog;
}

export async function preparePublic(w: AppWorkspace, form = false) {
  const source = form ? contactExample : inspectionExample;
  const app = await publishFor(w, source, form ? [w.owner] : [w.owner, w.admin, w.reviewer]);
  const scope = app.summary.scope;
  const { appId } = scope;
  const collectionId = source.manifest.collections[0]!.id;
  const privateText = "Reviewer only " + w.tag;
  const hiddenSite = "Unselected site " + w.tag;
  let row: string | undefined;
  if (!form) {
    const seed = await appClient(w.owner, scope);
    try {
      const result = await seed.run({
        op: "ocw.db.create",
        alias: "visits",
        values: { ...sampleVisit, report: privateText },
      });
      if (result.kind !== "saved") throw new Error("Missing public copy source.");
      row = result.id;
      const hidden = await seed.run({
        op: "ocw.db.create",
        alias: "visits",
        values: { ...sampleVisit, site: hiddenSite },
      });
      expect(hidden.kind).toBe("saved");
      const read = await seed.run({ op: "ocw.db.query", alias: "visits", query: {} });
      const actual = JSON.stringify(read);
      expect(actual.includes(privateText) && actual.includes(hiddenSite)).toBe(true);
    } finally {
      await seed.close();
    }
  }
  const proposal = row
    ? { mode: "read" as const, collectionId, fields: ["site", "due"], rows: [row], days: 2 }
    : { mode: "submit" as const, collectionId, fields: ["message"], days: 2 };
  return {
    appId,
    scope,
    row,
    privateText,
    hiddenSite,
    request: { kind: "public" as const, scope, proposal },
  };
}
export type PublicExample = Awaited<ReturnType<typeof preparePublic>>;

export async function approvePublic(w: AppWorkspace, p: PublicExample) {
  const review = await requestReview(w.admin, p.appId, p.request);
  const ui = await showReview(w.reviewer, review);
  if (p.row) {
    await expect(ui).toContainText("West annex");
    await expect(ui).not.toContainText(p.hiddenSite);
    await expect(ui).not.toContainText(p.privateText);
  } else await expect(ui).toContainText("Message");
  await vote(w.reviewer, review, "Approve public access", "applied");
  return review;
}

/** Read the one-use response locally. Never log it, assert against the URL
 * itself or copy a public link through a system clipboard. */
export async function revealLink(w: AppWorkspace, p: PublicExample, op: "activate" | "rotate" = "activate") {
  const dialog = await publicTab(w, p.appId);
  await dialog
    .getByRole("button", { name: op === "activate" ? "Activate link" : "Rotate link", exact: true })
    .click();
  const result = w.admin.page.waitForResponse((r) => r.url().endsWith(appPath(p.appId) + "/public/" + op));
  await dialog
    .getByRole("button", {
      name: op === "activate" ? "Activate and reveal" : "Confirm rotation",
      exact: true,
    })
    .click();
  const r = await result;
  if (r.status() !== 200) throw new Error("Approved link could not be issued.");
  const parsed = MiniAppLinkReveal.safeParse(await r.json());
  if (!parsed.success) throw new Error("Unexpected link response.");
  const uri = new URL(parsed.data.url);
  if (
    uri.origin !== publicOrigin() ||
    uri.pathname !== MINI_APP_PUBLIC_PATH ||
    uri.search ||
    !/^#[A-Za-z0-9_-]{43}$/.test(uri.hash)
  )
    throw new Error("Unexpected public origin.");
  await expect(dialog.getByRole("button", { name: "Copy link" })).toBeVisible();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Copy link" })).toHaveCount(0);
  return { handle: uri.hash.slice(1), link: parsed.data.link };
}
export async function revokeLink(w: AppWorkspace, p: PublicExample) {
  const dialog = await publicTab(w, p.appId);
  await dialog.getByRole("button", { name: "Revoke link", exact: true }).click();
  const operation = w.admin.page.waitForResponse((r) =>
    r.url().endsWith(appPath(p.appId) + "/public/revoke"),
  );
  await dialog.getByRole("button", { name: "Confirm revocation", exact: true }).click();
  expect((await operation).status()).toBe(200);
  await expect(dialog.getByRole("button", { name: "Rotate link", exact: true })).toHaveCount(0);
}

export async function visitPublic(w: AppWorkspace, handle: string, forbidden: string[] = []) {
  const page = await w.visitor.newPage();
  await page.emulateMedia({ colorScheme: w.theme });
  const url = publicOrigin() + MINI_APP_PUBLIC_PATH;
  const observations = { privateTraffic: false, credentials: false, secretInUrl: false };
  const exchange = publicOrigin() + MINI_APP_ACTION_PATH;
  const viewer = process.env.OCW_APP_VIEWER_ORIGIN + "/api/v1/mini-apps/viewer/abi-1";
  page.on("request", (req) => {
    if (![url, exchange, viewer].includes(req.url()) && !req.url().endsWith("/favicon.ico"))
      observations.privateTraffic = true;
    if (req.url().includes(handle)) observations.secretInUrl = true;
    if (req.headers().cookie || req.headers().authorization) observations.credentials = true;
  });
  const exchangeResult = page.waitForResponse((r) => r.url() === exchange);
  try {
    await page.goto(url + "#" + handle, { waitUntil: "domcontentloaded" });
  } catch {
    throw new Error("The local public page failed to load.");
  }
  const response = await exchangeResult;
  expect(response.status()).toBe(200);
  const json = await response.text();
  expect([...forbidden, handle].some((value) => json.includes(value))).toBe(false);
  const parsed = MiniAppPublicResponse.safeParse(JSON.parse(json));
  if (!parsed.success || !("projection" in parsed.data)) throw new Error("Unexpected anonymous projection.");
  const headers = await response.request().allHeaders();
  expect(
    !!(headers.cookie || headers.authorization || headers.referer || response.headers()["set-cookie"]),
  ).toBe(false);
  const form = parsed.data.projection.mode === "submit";
  const frame = page.locator(form ? 'iframe[title="Form fields"]' : 'iframe[title="Read-only entries"]');
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  await expect(frame.contentFrame().locator("body")).toContainText(/\S/);
  expect(page.url() === url).toBe(true);
  expect((await w.visitor.cookies()).length).toBe(0);
  expect(observations).toEqual({ privateTraffic: false, credentials: false, secretInUrl: false });
  const persisted = await page.evaluate(() => localStorage.length + sessionStorage.length);
  expect(persisted).toBe(0);
  return {
    page,
    frame,
    content: frame.contentFrame(),
    observations,
    attempt: "attempt" in parsed.data ? parsed.data.attempt : undefined,
  };
}

export async function anonymousPost(page: Page, handle: string, action: object) {
  if (new URL(page.url()).origin !== publicOrigin()) throw new Error("Missing anonymous document.");
  return page.evaluate(
    async ({ handle, action, path }) => {
      const res = await fetch(path, {
        method: "POST",
        credentials: "omit",
        cache: "no-store",
        mode: "same-origin",
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...action, handle }),
      });
      const text = await res.text();
      return {
        status: res.status,
        unavailable: text === JSON.stringify({ error: { code: "not_found", message: "Not found" } }),
        submitted: text === JSON.stringify({ submitted: true }),
      };
    },
    { handle, action, path: MINI_APP_ACTION_PATH },
  );
}
export const hiddenResponse = { status: 404, unavailable: true, submitted: false };
