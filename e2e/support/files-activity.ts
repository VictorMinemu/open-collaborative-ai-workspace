import { randomUUID } from "node:crypto";
import type { APIRequestContext, Browser, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { ADMIN, shot } from "../tests/env";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "./actors";
import { filesUrl, type SeedFile, seedSavedFile } from "./agent-files";
import { type AgentRef, screenChecks } from "./agent-section";
import { freshPersonalBot } from "./bot-tools";

/** Non-shared fixture identities keep the Files, approval and project journeys independent of the other specs. */
export function member(key: string, name = "Ana Rojas"): Actor {
  return { name, email: "files-" + key + "@ocw.test", password: "files-test-password-0730" };
}

export async function newAgent(
  api: APIRequestContext,
  person: Actor,
  userId: string,
  name = "Nova",
): Promise<AgentRef> {
  const agent = await freshPersonalBot(person, userId);
  const patch = await api.patch("/api/v1/agents/" + agent.id, { data: { name, color: "rose" } });
  expect(patch.ok(), await patch.text()).toBeTruthy();
  const skipped = await api.post("/api/v1/agents/" + agent.id + "/onboarding", { data: { action: "skip" } });
  expect(skipped.ok(), await skipped.text()).toBeTruthy();
  return { ...agent, name };
}

export async function workspace(browser: Browser, key: string, role: "developer" | "lead" = "developer") {
  const admin = await apiAs(ADMIN);
  const actor = member(key + "-" + test.info().project.name + "-" + randomUUID().slice(-6));
  const userId = await ensureMember(admin, actor, role);
  const api = await apiAs(actor);
  const bot = await newAgent(api, actor, userId);
  const project = test.info().project.name;
  const { page, context } = await openAs(browser, actor, project);
  const save = (file: SeedFile) => seedSavedFile(admin, actor, file);
  const open = async (file: SeedFile) => {
    const saved = await save(file);
    const url = BASE_URL + filesUrl(bot.id, "saved", saved.id);
    await page.goto(url);
    await expect(page.getByTestId("file-viewer-name")).toHaveText(saved.name, { timeout: 20000 });
    return { saved, url };
  };
  const close = async () => {
    await context.close();
    await api.dispose();
    await admin.dispose();
  };
  return { admin, bot, api, actor, userId, page, save, open, project, close };
}

/** Check the live surface in each theme and store only the states named in the 07.30 review matrix. */
export async function captureThemes(
  page: Page,
  state: string,
  root = '[data-testid="file-viewer"]',
  touch: string = root,
) {
  const width = page.viewportSize()?.width;
  const name = "0730-" + state + "-" + width;
  const viewport = page.viewportSize();
  if (viewport) await page.mouse.move(viewport.width - 3, viewport.height - 3);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 12000 });
  try {
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      const label = name + "-" + theme;
      await screenChecks(page, label, { root, touch });
      await shot(page, label);
    }
  } finally {
    await page.emulateMedia({ colorScheme: "light" });
  }
}

export const savedText = (name: string, text: string, contentType = "text/plain") => ({
  name,
  bytes: Buffer.from(text),
  contentType,
});
