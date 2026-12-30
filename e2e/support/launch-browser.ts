import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { APIRequestContext, APIResponse, Browser, Request, Response, Route } from "@playwright/test";
import { expect, type Locator, type Page } from "@playwright/test";
import { WorkCardInvalidation } from "../../packages/contracts/src/agent-cards.ts";
import {
  AiChatGrant,
  AiChatSnapshot,
  AiPostedMessageResponse,
  AiUsageToday,
} from "../../packages/contracts/src/ai-chat.ts";
import {
  ChannelSummary,
  Message,
  MessageCreatedEvent,
  MessagePage,
  ThreadResponse,
} from "../../packages/contracts/src/chat.ts";
import { ApiError, Id } from "../../packages/contracts/src/common.ts";
import { MeResponse } from "../../packages/contracts/src/identity.ts";
import {
  type Member,
  MemberList,
  PermissionRule,
  UnitMemberList,
} from "../../packages/contracts/src/organization.ts";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions.ts";
import { ServerFrame } from "../../packages/contracts/src/realtime.ts";
import {
  PostArtifactResultRequest,
  PostArtifactResultResponse,
  type SessionArtifactItem,
  SessionArtifactLink,
  SessionArtifactLinkRequest,
  SessionArtifactList,
} from "../../packages/contracts/src/session-artifacts.ts";
import {
  WorkLaunchAction,
  WorkLaunchOpen,
  WorkLaunchRefresh,
  WorkLaunchReview,
  WorkLaunchReviewRequest,
  type WorkLaunchSource,
  workLaunchPrompt,
} from "../../packages/contracts/src/work-launch.ts";
import {
  StartFromReview,
  WorkAdmissionList,
  WorkAdmissionStatus,
  WorkLaunchStatus,
  WorkSession,
  WorkSessionDetail,
  WorkSessionDraft,
  WorkSessionFollow,
  WorkSessionList,
} from "../../packages/contracts/src/work-session.ts";
import type { ArtifactProject, BrowserActor } from "./artifact-browser.ts";
import { assertArtifactProof } from "./artifact-proof.ts";
import type { NewSessionChip } from "./new-session.ts";

type Reader = WorkLaunchReview["readers"][number];
type Guest = Pick<Reader, "userId" | "displayName">;
type Entry = {
  page: Page;
  profile: "web" | "compose";
  project: string;
  source: WorkLaunchSource;
  label: string;
};

export type KeyboardLaunch = Entry & {
  folder: { id: string; name: string };
  device: { id: string; name: string; ownerId: string };
  requesterId: string;
  runtime: WorkLaunchReview["runtime"];
  model: string;
  task: string;
  guests: readonly Guest[];
  hostConsent: boolean;
  ai?: { proposal: string; edited: string };
  // Use independently prepared roster, permission, attribution and exclusion expectations.
  verify(review: WorkLaunchReview): void | Promise<void>;
};

function onSource({ page, source }: Entry) {
  const url = new URL(page.url());
  if (url.origin !== process.env.OCW_E2E_BASE_URL) return false;
  const prefix = source.kind === "ai_chat" ? "/chat/ai/" : "/chat/";
  return (
    url.pathname === `${prefix}${source.conversationId}` &&
    url.searchParams.get("thread") === (source.kind === "thread" ? source.threadRootId : null)
  );
}

function entryButton({ page, source }: Entry) {
  if (source.kind === "thread")
    return page.getByTestId("thread-panel").getByRole("button", { name: "Thread options", exact: true });
  if (source.kind === "ai_chat") return page.getByTestId("ai-chat-header").getByTestId("ai-chat-menu-button");
  return page.getByTestId("channel-menu");
}

async function next(page: Page, target: Locator, key = "Tab") {
  await page.keyboard.press(key);
  await expect(target).toBeFocused();
}

// Navigate actual controls. Never synthesize an option click to recover lost focus.
async function reach(page: Page, target: Locator, key: "ArrowDown" | "Tab", candidates: Locator) {
  await expect(target).toBeVisible();
  const limit = (await candidates.count()) + 2;
  for (let n = 0; n < limit; n++) {
    if (await target.evaluate((el) => el === document.activeElement)) break;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused();
}

// The sheet uses moveSurfaceFocus. Its aria-disabled rows can receive
// keyboard focus, and the separate Close control is outside this sequence.
export function launchSheetKeys(rows: readonly { launch: boolean; disabled: boolean }[]) {
  const index = rows.findIndex((row) => row.launch);
  invariant(index >= 0 && !rows[index]?.disabled && rows.filter((row) => row.launch).length === 1);
  return ["Home", ...Array<string>(index).fill("ArrowDown")];
}

async function focusLaunchInSheet(page: Page, sheet: Locator, item: Locator) {
  const inside = () => sheet.evaluate((node) => node.contains(document.activeElement));
  if (!(await inside())) {
    await page.keyboard.press("Tab");
    try {
      await expect.poll(inside).toBe(true);
    } catch {
      const where = await page.evaluate(() => {
        const active = document.activeElement;
        if (!active || active === document.body) return "body";
        if (active.matches('[data-testid="ai-chat-menu-button"]')) return "trigger";
        if (active.closest('[aria-hidden="true"], [inert], [data-base-ui-inert]')) return "background";
        return "outside";
      });
      if (where === "trigger") throw new Error("Chat menu retained focus");
      if (where === "body") throw new Error("Chat menu lost focus");
      if (where === "background") throw new Error("Focus moved behind the chat menu");
      throw new Error("Focus left the chat menu");
    }
  }
  const choices = sheet.locator("[data-surface-item]");
  const keys = launchSheetKeys(
    await choices.evaluateAll((nodes) =>
      nodes.map((node) => ({
        launch: node.matches('[data-testid="ai-chat-menu-create-work-zone"]'),
        disabled: node.matches(':disabled,[aria-disabled="true"]'),
      })),
    ),
  );
  for (const [index, key] of keys.entries()) {
    await page.keyboard.press(key);
    await expect(choices.nth(index)).toBeFocused();
  }
  await expect(item).toBeFocused();
  await expect(item).toBeEnabled();
}

async function openChooser(entry: Entry) {
  assertArtifactProof(entry.profile);
  const { page, project, source } = entry;
  const mobile = project === "mobile";
  expect(mobile || project === "desktop").toBe(true);
  expect(page.viewportSize()).toEqual(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
  expect(onSource(entry)).toBe(true);
  // new-session imports actors and the test environment. Load it only after the guard.
  const { newSessionDialog } = await import("./new-session.ts");
  const trigger = entryButton(entry);
  const ai = source.kind === "ai_chat";
  await expect(trigger).toHaveAccessibleName(
    ai ? "Chat options" : source.kind === "thread" ? "Thread options" : "Channel options",
  );
  await trigger.focus();
  await expect(trigger).toBeFocused();
  await page.keyboard.press(ai && mobile ? "Enter" : "ArrowDown");
  const item = page
    .getByTestId(ai ? "ai-chat-menu-create-work-zone" : "chat-create-work-zone")
    .filter({ visible: true });
  await expect(item).toHaveAccessibleName("Create Work Zone");
  if (ai && mobile) {
    const sheet = page.getByTestId("ai-chat-menu").filter({ visible: true });
    await expect(sheet).toHaveAttribute("data-surface", "sheet");
    await focusLaunchInSheet(page, sheet, item);
  } else {
    // Base UI moves focus after mounting the portal. Wait for each actual
    // movement so repeated keyboard opens cannot outrun its focus manager.
    const menu = page.getByRole("menu").filter({ has: item });
    const options = menu.getByRole("menuitem");
    const focused = () => options.evaluateAll((nodes) => nodes.findIndex((node) => node.matches(":focus")));
    await expect.poll(focused).toBeGreaterThanOrEqual(0);
    const count = await options.count();
    for (let n = 0; n < count; n++) {
      if (await item.evaluate((node) => node === document.activeElement)) break;
      const previous = await focused();
      await page.keyboard.press("ArrowDown");
      await expect
        .poll(async () => {
          const index = await focused();
          return index >= 0 && index !== previous;
        })
        .toBe(true);
    }
    await expect(item).toBeFocused();
  }
  await page.keyboard.press("Enter");
  const dialog = newSessionDialog(page);
  const task = dialog.getByTestId("first-prompt");
  await expect(dialog).toHaveAccessibleName("What are we working on?");
  await expect(task).toHaveAccessibleName("What are we working on?");
  await expect(dialog.getByTestId("chip-folder")).toBeVisible({ timeout: 15_000 });
  await expect(task).toBeFocused();
  await expect(dialog.getByTestId("first-prompt-attach")).toHaveCount(0);
  await expect(dialog.getByTestId("start-session")).toBeDisabled();
  return { dialog, task, trigger };
}

/** Exercise dismissal without posting even a review. */
export async function checkLaunchEscape(entry: Entry) {
  const { dialog, trigger } = await openChooser(entry);
  await entry.page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(onSource(entry)).toBe(true);
}

async function choose(entry: KeyboardLaunch, chip: NewSessionChip, selector: string) {
  const { page } = entry;
  const { newSessionChip, newSessionSurface } = await import("./new-session.ts");
  const button = newSessionChip(page, chip);
  await next(page, button);
  await page.keyboard.press("ArrowDown");
  const surface = newSessionSurface(page, chip);
  await expect(surface).toHaveAttribute("data-surface", entry.project === "mobile" ? "sheet" : "popover");
  const option = surface.locator(selector);
  await expect(option).toBeVisible({ timeout: 15_000 });
  await expect(option).toBeEnabled();
  // A second Down enters an open chip. Phone sheets intentionally leave initial focus on the trigger.
  if (await button.evaluate((el) => document.activeElement === el)) await page.keyboard.press("ArrowDown");
  if (!(await surface.evaluate((el) => el.contains(document.activeElement)))) {
    await reach(page, option, "Tab", surface.locator("button, input"));
  }
  await page.keyboard.press("Home");
  await reach(page, option, "ArrowDown", surface.locator("[data-surface-item]"));
  await page.keyboard.press("Enter");
  if (chip === "model") {
    const efforts = surface.getByRole("group", { name: "How hard to think" });
    await expect.poll(async () => !(await surface.isVisible()) || (await efforts.isVisible())).toBe(true);
    if (await efforts.isVisible()) await page.keyboard.press("Escape");
  }
  await expect(surface).toBeHidden();
  await expect(button).toBeFocused();
  if (chip === "where") await expect(button).toHaveAccessibleName(/, Online$/u);
}

function person({ userId, displayName }: Guest) {
  return `${displayName} · ${userId.slice(0, 8)}…${userId.slice(-6)}`;
}

async function selectDestination(input: KeyboardLaunch, dialog: Locator) {
  const { page, folder, device, runtime, model, guests } = input;
  for (const id of [folder.id, device.id]) expect(/^[0-9a-f-]{36}$/u.test(id)).toBe(true);
  const dictate = dialog.getByTestId("first-prompt-dictate");
  if ((await dictate.isVisible()) && (await dictate.isEnabled())) await next(page, dictate);
  await choose(input, "folder", `[data-folder-id="${folder.id}"] [data-testid="project-option"]`);
  await choose(input, "where", `[data-testid="where-option"][data-device-id="${device.id}"]`);
  await choose(input, "mode", '[data-testid="mode-option"][data-value="default"]');
  expect(/^[\w./-]+$/u.test(model) && model !== "default").toBe(true);
  await choose(
    input,
    "model",
    `[data-testid="model-option"][data-runtime="${runtime}"][data-value="${model}"]`,
  );
  const add = dialog.getByRole("button", { name: "Add people", exact: true });
  await next(page, add);
  const controls = dialog.locator("button, input, textarea");
  if (guests.length) {
    await page.keyboard.press("Enter");
    const search = dialog.getByRole("textbox", { name: "Find project members", exact: true });
    await next(page, search);
    for (const guest of guests) {
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.insertText(guest.displayName);
      const row = dialog.getByRole("button", { name: person(guest), exact: true });
      await reach(page, row, "Tab", controls);
      await page.keyboard.press("Enter");
      await expect(row).toHaveCount(0);
      await expect(dialog.getByText(person(guest), { exact: true })).toBeVisible();
      await expect(search).toBeFocused();
    }
    const removals = dialog.getByRole("button", { name: "Remove", exact: true });
    await expect(removals).toHaveCount(guests.length);
    for (const remove of (await removals.all()).reverse()) await next(page, remove, "Shift+Tab");
    await next(page, dialog.getByRole("button", { name: "Done", exact: true }), "Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(add).toBeFocused();
    for (const remove of await dialog.getByRole("button", { name: "Remove", exact: true }).all())
      await next(page, remove);
  }
  await next(page, dialog.getByRole("button", { name: "Cancel", exact: true }));
  const review = dialog.getByTestId("start-session");
  await expect(review).toHaveAccessibleName("Review session");
  await expect(review).toBeEnabled({ timeout: 15_000 });
  await next(page, review);
}

const accessLabels: Record<Reader["permissions"][number], string> = {
  "work_session.read": "Read session",
  "work_session.comment": "Comment",
  "work_session.prompt": "Send prompts",
  "work_session.steer": "Steer",
  "work_session.queue": "Queue prompts",
  "work_session.reorder_queue": "Reorder queue",
  "work_session.cancel": "Cancel work",
  "work_session.approve": "Approve actions",
  "work_session.files_view": "View files",
  "work_session.files_request": "Request files",
  "work_session.files_download": "Download files",
  "work_session.files_share": "Share files",
  "work_session.diff_view": "View changes",
  "work_session.terminal_view": "View terminal",
  "work_session.full_control": "Full control",
};

async function reviewByEnter(input: KeyboardLaunch, dialog: Locator, previous?: WorkLaunchReview) {
  const { page, source, task, folder, device, requesterId, runtime, model, ai } = input;
  const [response] = await Promise.all([
    page.waitForResponse((r) => {
      const url = new URL(r.url());
      return (
        r.request().method() === "POST" &&
        (url.origin === process.env.OCW_E2E_BASE_URL || url.origin === process.env.OCW_E2E_API_URL) &&
        url.pathname === "/api/v1/work-sessions/launch-review"
      );
    }),
    page.keyboard.press("Enter"),
  ]);
  expect(response.status()).toBe(200);
  const sent = WorkLaunchReviewRequest.safeParse(response.request().postDataJSON());
  const received = WorkLaunchReview.safeParse(await response.json());
  if (!sent.success || !received.success) throw Error("Invalid launch review exchange");
  const body = sent.data;
  const review = received.data;
  expect(onSource(input)).toBe(true);
  for (const value of [body, review]) {
    expect(value.source.kind === source.kind && value.source.conversationId === source.conversationId).toBe(
      true,
    );
    if (source.kind === "thread")
      expect(value.source.kind === "thread" && value.source.threadRootId === source.threadRootId).toBe(true);
    expect(value.deviceId === device.id && value.projectId === folder.id).toBe(true);
    expect(value.runtime === runtime && value.settings.model === model).toBe(true);
    expect(value.settings.permissionMode === "default" && value.task === task).toBe(true);
  }
  const ids = new Set([requesterId, device.ownerId, ...input.guests.map((guest) => guest.userId)]);
  expect(body.readerIds.length === ids.size && body.readerIds.every((id) => ids.has(id))).toBe(true);
  expect(review.readers.length === ids.size && review.readers.every((r) => ids.has(r.userId))).toBe(true);
  expect(review.readers.find((r) => r.creator)?.userId === requesterId).toBe(true);
  expect(review.readers.find((r) => r.host)?.userId === device.ownerId).toBe(true);
  expect(review.requiresHostConsent).toBe(input.hostConsent);
  expect(review.operationId === body.operationId && Date.parse(review.expiresAt) > Date.now()).toBe(true);
  if (previous) {
    const ref = body.previousReview;
    expect(ref?.reviewId === previous.reviewId && ref.operationId === previous.operationId).toBe(true);
    expect(ref?.revision === previous.revision && ref.fingerprint === previous.fingerprint).toBe(true);
    expect(review.operationId !== previous.operationId && review.reviewId !== previous.reviewId).toBe(true);
    expect(body.summary === ai?.edited && review.summary === ai?.edited).toBe(true);
  } else {
    expect(!body.previousReview && body.summary === undefined).toBe(true);
    expect(review.summary === (ai?.proposal ?? null)).toBe(true);
  }
  await input.verify(structuredClone(review));

  const title = "Review your Work Zone session";
  await expect(dialog).toHaveAccessibleName(title);
  await expect(dialog.getByRole("heading", { name: title }).locator('span[tabindex="-1"]')).toBeFocused();
  await expect(dialog).toContainText(input.label);
  await expect(dialog).toContainText(runtime === "claude-code" ? "Claude Code" : "Codex");
  await expect(dialog).toContainText("Ask first");
  if (source.kind === "thread") await expect(dialog).toContainText(source.threadRootId.slice(0, 8));
  await expect(dialog).toContainText(`${folder.name} on ${device.name}`);
  await expect(dialog).toContainText(task);
  await expect(dialog).toContainText(model);
  await expect(dialog.locator("time")).toHaveAttribute("datetime", review.expiresAt);
  const list = dialog.getByRole("heading", { name: "Who can read this session" }).locator("..");
  const rows = list.locator(":scope > ul > li");
  await expect(rows).toHaveCount(ids.size);
  for (const reader of review.readers) {
    const row = rows.filter({ hasText: person(reader) });
    await expect(row).toHaveCount(1);
    if (reader.host) await expect(row).toContainText("Device owner");
    if (reader.creator) await expect(row).toContainText("You · Creator");
    if (reader.administrator) await expect(row).toContainText("Administrator");
    if (reader.sourceAccess) await expect(row).toContainText(`Source · ${reader.sourceAccess}`);
    await expect(row).toContainText(`Destination · ${reader.template}`);
    expect(reader.permissions.includes("work_session.read")).toBe(true);
    await expect(row.locator("p").last()).toHaveText(
      reader.permissions.map((right) => accessLabels[right]).join(", "),
    );
  }
  await expect(list.getByText("The device owner must approve your request before work starts.")).toHaveCount(
    input.hostConsent ? 1 : 0,
  );
  for (const omitted of review.omitted)
    await expect(list).toContainText(`${person(omitted)} · Source · ${omitted.access}`);
  if (ai) {
    const people = [...review.readers, ...review.omitted];
    const contributors = dialog.locator("ol > li");
    await expect(contributors).toHaveCount(review.attribution.length);
    for (const [index, { author }] of review.attribution.entries()) {
      const name =
        author.kind === "assistant" ? "Assistant" : person(people.find((p) => p.userId === author.userId)!);
      await expect(contributors.nth(index)).toHaveText(name);
    }
    await expect(dialog).toContainText("untrusted context");
    await expect(dialog).toContainText("private processing");
  }
  return review;
}

/** Opens and checks a proposal. Leaves the current checkbox focused and unchecked. */
export async function reviewLaunchWithKeys(input: KeyboardLaunch) {
  assertArtifactProof(input.profile);
  const { page, ai } = input;
  expect((input.source.kind === "ai_chat") === !!ai).toBe(true);
  expect(input.task === input.task.trim() && input.task.length > 0).toBe(true);
  const { dialog, task, trigger } = await openChooser(input);
  await page.keyboard.insertText(input.task);
  await expect(task).toHaveValue(input.task);
  await selectDestination(input, dialog);
  const check = dialog.getByRole("checkbox", {
    name: ai
      ? "I confirm this summary, task, device and access for the listed session readers."
      : "I confirm this task, device and access for everyone listed.",
    exact: true,
  });
  const create = dialog.getByRole("button", { name: "Create Work Zone", exact: true });
  const back = dialog.getByRole("button", { name: "Back", exact: true });
  let review = await reviewByEnter(input, dialog);
  await expect(check).not.toBeChecked();
  await expect(create).toBeDisabled();
  if (ai) {
    expect(ai.edited !== ai.proposal && ai.edited.trim().length > 0).toBe(true);
    const summary = dialog.getByRole("textbox", { name: "AI chat summary", exact: true });
    const update = dialog.getByRole("button", { name: "Review changes", exact: true });
    await next(page, summary);
    await expect(summary).toHaveValue(ai.proposal);
    await expect(update).toBeDisabled();
    await next(page, check);
    await page.keyboard.press("Space");
    await expect(create).toBeEnabled();
    await next(page, summary, "Shift+Tab");
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("Backspace");
    await expect(summary).toHaveAttribute("aria-invalid", "true");
    await expect(check).not.toBeChecked();
    for (const control of [create, check, update]) await expect(control).toBeDisabled();
    await page.keyboard.insertText(ai.edited);
    await expect(summary).toHaveValue(ai.edited);
    await expect(update).toBeEnabled();
    await expect(create).toBeDisabled();
    await next(page, update);
    review = await reviewByEnter(input, dialog, review);
    await next(page, summary);
    await expect(summary).toHaveValue(ai.edited);
    await expect(update).toBeDisabled();
  }
  await next(page, check);
  await expect(check).not.toBeChecked();
  await expect(create).toBeDisabled();
  return { review, dialog, check, create, back, trigger, task };
}

type Reviewed = Awaited<ReturnType<typeof reviewLaunchWithKeys>>;

/** Separate, non-creating branch. The caller checks zero starts and zero published cards. */
export async function backFromLaunch({ check, back, task, dialog, trigger, review }: Reviewed) {
  const page = dialog.page();
  await expect(check).toBeFocused();
  await next(page, back);
  await page.keyboard.press("Enter");
  await expect(task).toBeFocused();
  await expect(task).toHaveValue(review.task);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
}

/** The caller owns the Enter key, the create observer and any lost-response barrier. */
export async function focusConfirmedLaunch({ check, back, create, review }: Reviewed) {
  const page = check.page();
  await expect(check).toBeFocused();
  await expect(check).not.toBeChecked();
  await page.keyboard.press("Space");
  await expect(check).toBeChecked();
  await expect(create).toBeEnabled();
  await next(page, back);
  await next(page, create);
  await expect(create).toBeInViewport();
  expect(Date.parse(review.expiresAt) > Date.now()).toBe(true);
}

export async function checkLaunchWaiting({ dialog, review }: Reviewed) {
  const panel = dialog.getByTestId("launch-request");
  await expect(panel.getByText("Waiting for the device owner", { exact: true })).toBeFocused();
  await expect(dialog.page().getByTestId("session-view")).toHaveCount(0);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await expect(dialog).not.toContainText(review.task);
  if (review.summary) await expect(dialog).not.toContainText(review.summary);
  await expect(dialog.getByRole("button", { name: "Withdraw request", exact: true })).toBeEnabled();
}

/** Exercise each theme and text size without collecting page or fixture contents. */
export async function inspectLaunchText({ dialog, check, back }: Reviewed) {
  const page = dialog.page();
  const before = await page.evaluate(() => ({
    size: document.documentElement.style.fontSize,
    dark: matchMedia("(prefers-color-scheme: dark)").matches,
    reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
  }));
  let restored = false;
  try {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await expect
        .poll(() =>
          page.evaluate(() => [
            document.documentElement.classList.contains("dark"),
            matchMedia("(prefers-reduced-motion: reduce)").matches,
          ]),
        )
        .toEqual([colorScheme === "dark", true]);
      for (const size of ["100%", "200%"]) {
        await page.evaluate((value) => {
          document.documentElement.style.fontSize = value;
        }, size);
        await expect
          .poll(() =>
            dialog.evaluate((el) => {
              const root = document.documentElement;
              const body = el.querySelector(".overflow-y-auto");
              return (
                !!body &&
                root.scrollWidth <= innerWidth + 1 &&
                el.scrollWidth <= el.clientWidth + 1 &&
                body.clientHeight > 0 &&
                body.scrollWidth <= body.clientWidth + 1
              );
            }),
          )
          .toBe(true);
        await expect(check).toBeFocused();
        await next(page, back);
        await next(page, check, "Shift+Tab");
        await expect(check).toBeInViewport();
      }
    }
  } finally {
    const results = await Promise.allSettled([
      page.evaluate((size) => {
        document.documentElement.style.fontSize = size;
      }, before.size),
      page.emulateMedia({
        colorScheme: before.dark ? "dark" : "light",
        reducedMotion: before.reduced ? "reduce" : "no-preference",
      }),
    ]);
    restored = results.every((result) => result.status === "fulfilled");
  }
  invariant(restored);
}

export async function withLaunchProof<T>(
  profile: "web" | "compose",
  begin: () => Promise<T>,
  env = process.env,
) {
  assertArtifactProof(profile, env);
  return begin();
}

type LaunchTarget = {
  organizationId: string;
  source: WorkLaunchSource;
  sessionId: string;
  initiatorId: string;
};

export function soleLaunch(target: LaunchTarget, here: readonly unknown[], elsewhere: readonly unknown[]) {
  const matching = (rows: readonly unknown[]) =>
    rows
      .map((item) => Message.parse(item))
      .filter(
        ({ card }) => card?.workCard?.kind === "launch" && card.workCard.sessionId === target.sessionId,
      );
  const messages = matching(here);
  const row = messages[0];
  const card = row?.card;
  const root = target.source.kind === "thread" ? target.source.threadRootId : null;
  if (
    messages.length !== 1 ||
    matching(elsewhere).length ||
    !row ||
    row.deletedAt ||
    row.organizationId !== target.organizationId ||
    row.conversationId !== target.source.conversationId ||
    row.threadId !== root ||
    row.authorKind !== "system" ||
    row.authorId !== null ||
    row.status !== "sent" ||
    row.body !== "Work Zone update" ||
    card?.platformOwned !== true ||
    card.workCard?.initiatorId !== target.initiatorId ||
    !card.actions.some(
      (action) => action.kind === "open" && action.target === `/work-zone/${target.sessionId}`,
    )
  ) {
    throw new Error("Expected a single bound launch in the reviewed conversation");
  }
  return { ...row, card };
}

const approved = [
  "channel",
  "thread",
  "replay",
  "live",
  "reconnect",
  "open",
  "follow",
  "unfollow",
  "review",
  "approval",
  "return",
  "download",
  "detached",
  "generationsZero",
] as const;
const denied = [
  "otherOrigins",
  "offline",
  "unavailable",
  "staleAction",
  "lostAccess",
  "unrelated",
  "rejected",
  "withdrawn",
  "expired",
  "hostReplaced",
  "actorDisabled",
  "sourceEdited",
  "membershipRemoved",
  "swapped",
  "previewOnly",
  "downloadRuleLost",
  "sourceLost",
] as const;
type Stage = (typeof approved)[number] | (typeof denied)[number];

export class LaunchChecks {
  static readonly stages = Object.freeze([...approved, ...denied]);
  private readonly complete = new Set<Stage>();
  record(key: Stage) {
    if (!LaunchChecks.stages.includes(key) || this.complete.has(key)) throw new Error("Invalid chat check");
    this.complete.add(key);
  }
  write(project: "desktop" | "mobile", env = process.env) {
    if (
      !["desktop", "mobile"].includes(project) ||
      !LaunchChecks.stages.every((key) => this.complete.has(key))
    )
      throw new Error("Chat verification incomplete");
    const { root, run, revision, build } = assertArtifactProof("web", env);
    const events = (names: readonly Stage[]) =>
      Object.fromEntries(names.map((name) => [name, this.complete.has(name)]));
    writeFileSync(
      join(root, `web-chat-${project}.json`),
      `${JSON.stringify({ run, revision, build, approved: events(approved), denied: events(denied) })}\n`,
      { mode: 0o600, flag: "wx" },
    );
  }
}

const base = "/api/v1";
const sessions = `${base}/work-sessions`;
const cold = { timeout: 30_000 };
const pathFor = (source: WorkLaunchSource) =>
  (source.kind === "ai_chat" ? "/chat/ai/" : "/chat/") +
  source.conversationId +
  (source.kind === "thread" ? `?thread=${source.threadRootId}` : "");
const web = () => new URL(process.env.OCW_E2E_BASE_URL ?? "").origin;
const originOf = (id: string) => `${sessions}/origins/${id}`;
const bySession = (id: string) => `${sessions}/${id}`;
const current = (r: Response, method: string, path: string) => {
  const url = new URL(r.url());
  return (
    r.request().method() === method &&
    url.pathname === path &&
    (url.origin === web() || url.origin === process.env.OCW_E2E_API_URL)
  );
};
async function read(response: APIResponse | Response, expected = 200) {
  expect(response.status()).toBe(expected);
  return (await response.json()) as unknown;
}
function invariant(value: unknown): asserts value {
  if (!value) throw new Error("Unexpected chat launch state");
}
async function detail(api: APIRequestContext, id: string) {
  return WorkSessionDetail.parse(await read(await api.get(bySession(id))));
}
async function currentOrigin(api: APIRequestContext, id: string) {
  const fresh = WorkLaunchRefresh.parse(await read(await api.get(originOf(id))));
  invariant(fresh.origin.messageId === id);
  return fresh;
}
async function history(api: APIRequestContext, source: WorkLaunchSource) {
  if (source.kind === "thread") {
    const response = await api.get(`${base}/messages/${source.threadRootId}/thread`);
    const { replies, root } = ThreadResponse.parse(await read(response));
    invariant(root.id === source.threadRootId && root.conversationId === source.conversationId);
    return replies;
  }
  const response = await api.get(`${base}/conversations/${source.conversationId}/messages?limit=50`);
  const view = MessagePage.parse(await read(response));
  invariant(view.nextBefore === null);
  return view.messages;
}

/** Pause delivery inside the disposable adapter. The API, queue and Device Link remain real. */
function observedHost() {
  const stops: string[] = [];
  let release!: () => void;
  let held: Promise<void>;
  function hold() {
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  }
  hold();
  const starts: { id: string; model?: string | null; mode: string }[] = [];
  const prompts: { id: string; text: string; mode?: string | null }[] = [];
  async function runtime() {
    assertArtifactProof("web");
    const { FakeRuntime } = await import("../../apps/local-runtime/src/fake/fake-runtime.ts");
    class HeldRuntime extends FakeRuntime {
      override async start(...args: Parameters<InstanceType<typeof FakeRuntime>["start"]>) {
        const [input] = args;
        starts.push({ id: input.sessionId, model: input.model ?? null, mode: input.permissionMode });
        await super.start(...args);
      }
      override async stop(id: string) {
        await super.stop(id);
        stops.push(id);
      }
      override async prompt(...args: Parameters<InstanceType<typeof FakeRuntime>["prompt"]>) {
        const [id, prompt] = args;
        prompts.push({ id, text: prompt.text, mode: prompt.permissionMode ?? null });
        await held;
        await super.prompt(...args);
      }
    }
    return new HeldRuntime("claude-code", 80, { findExecutable: () => null });
  }
  return { runtime, starts, prompts, stops, hold, release: () => release() };
}
type Host = ReturnType<typeof observedHost>;
type Viewport = "desktop" | "mobile";
export function launchViewport(project: string): Viewport {
  invariant(project === "desktop" || project === "mobile");
  return project;
}
// Both adjacent suites promote the same synthetic colleague. A role-only administrator
// outside the reviewed audience correctly prevents disclosure. Keep this restriction
// local to the new disposable project, and never change an unknown reader.
export function adjacentLaunchAdmin(
  roster: readonly Pick<Member, "userId" | "email" | "role" | "status">[],
  owner: string,
  expectedEmail: string,
) {
  const admins = roster.filter((member) => member.role === "admin" && member.status === "active");
  invariant(admins.filter((member) => member.userId === owner).length === 1);
  const others = admins.filter((member) => member.userId !== owner);
  if (!others.length) return;
  invariant(others.length === 1 && others[0]?.email === expectedEmail);
  return others[0].userId;
}

async function boundLaunchAudience(f: ArtifactProject, admin: Guest, input?: KeyboardLaunch) {
  const { VICTOR } = await import("./ai-chat.ts");
  const { members } = MemberList.parse(await read(await f.admin.get(`${base}/members`)));
  const extra = adjacentLaunchAdmin(members, admin.userId, VICTOR.email);
  if (!extra) return;
  if (input) await refusedDestination(f, input, "claude-code");
  const { artifactRule } = await import("./artifact-browser.ts");
  await artifactRule(f, extra, f.unitId, G.VIEW, "deny");
}

async function administrator(f: ArtifactProject) {
  const { user, organization } = MeResponse.parse(await read(await f.admin.get(`${base}/me`)));
  invariant(organization.id === f.organizationId && organization.role === "admin");
  // Project creation already seats its creator. Check both independent leads and both members.
  const path = `${base}/units/${f.unitId}/members`;
  const { members } = UnitMemberList.parse(await read(await f.admin.get(path)));
  for (const [id, orgRole, role] of [
    [user.id, "admin", "lead"],
    [f.owner.userId, "lead", "lead"],
    [f.alex.userId, "developer", "member"],
    [f.reviewer.userId, "developer", "member"],
  ] as const) {
    const seat = members.find((member) => member.userId === id);
    invariant(seat?.status === "active" && seat.orgRole === orgRole && seat.role === role);
  }
  return { userId: user.id, displayName: user.name };
}
function keyboard(
  f: ArtifactProject,
  source: WorkLaunchSource,
  label: string,
  guests: readonly Guest[],
  hostConsent: boolean,
  requester = f.alex,
): KeyboardLaunch {
  return {
    profile: "web",
    project: f.width === 390 ? "mobile" : "desktop",
    page: requester.page,
    source,
    label,
    folder: { id: f.projectId, name: f.projectName },
    device: { id: f.deviceId, name: f.deviceName, ownerId: f.owner.userId },
    requesterId: requester.userId,
    runtime: "claude-code",
    model: "sonnet",
    task: "Review the project milestones.",
    guests,
    hostConsent,
    verify(review) {
      invariant(
        review.adminAccess &&
          review.readers.some((r) => r.administrator && guests.some((g) => g.userId === r.userId)),
      );
      invariant(review.readers.find((r) => r.creator)?.permissions.includes(G.PROMPT));
      if (source.kind !== "ai_chat")
        invariant(!review.tainted && !review.omitted.length && !review.attribution.length);
    },
  };
}
function confirm(review: WorkLaunchReview, raw: unknown) {
  const body = StartFromReview.parse(raw);
  invariant(
    body.operationId === review.operationId &&
      body.origin.reviewId === review.reviewId &&
      body.origin.fingerprint === review.fingerprint &&
      body.origin.revision === review.revision &&
      body.origin.confirmed,
  );
  return body;
}
function launched(f: ArtifactProject, session: WorkSession, requester = f.alex) {
  invariant(
    session.createdBy === requester.userId &&
      session.projectId === f.projectId &&
      session.deviceId === f.deviceId &&
      session.runtime === "claude-code" &&
      session.model === "sonnet" &&
      session.permissionMode === "default" &&
      !session.checkoutConflict,
  );
  f.defer(async () => {
    if ((await detail(requester.api, session.id)).session.status !== "archived")
      await read(await requester.api.post(`${bySession(session.id)}/archive`, { data: {} }));
  });
  return session.id;
}
type RequestedWrite = {
  workSessionId: string;
  canDecide?: boolean | undefined;
  status: string;
  request: { tool: string; paths: string[] };
};
export function pendingWrite(id: string, rows: readonly RequestedWrite[]) {
  const current = rows.filter((row) => row.status === "pending");
  const row = current[0];
  return (
    current.length === 1 &&
    row?.workSessionId === id &&
    row.canDecide === true &&
    row.request.tool === "Write" &&
    row.request.paths.length === 1 &&
    row.request.paths[0] === "notes/ocw-change-1.md"
  );
}
async function declineWrite(requester: BrowserActor, id: string, observer?: Locator) {
  // The host approved one launch only. The adapter must still wait for a separate decision on its first write.
  const { page, api } = requester;
  const banner = page.getByTestId("approval-banner");
  await expect(banner).toBeVisible(cold);
  if (observer) await expect(observer.getByRole("status")).toHaveText("Waiting for approval", cold);
  const { approvals } = await detail(api, id);
  invariant(pendingWrite(id, approvals));
  await banner.getByTestId("deny").press("Enter");
  await banner.getByTestId("confirm-deny").press("Enter");
  await expect
    .poll(async () => {
      const response = await detail(api, id);
      return response.approvals.some(
        (row) => row.status === "denied" && row.decision === "deny" && row.decidedBy === requester.userId,
      );
    }, cold)
    .toBe(true);
}

async function oneTurn(f: ArtifactProject, id: string, host: Host, expected: string, requester = f.alex) {
  const sent = () => host.prompts.filter((p) => p.id === id);
  await expect.poll(() => sent().length, cold).toBe(1);
  const started = host.starts.filter((p) => p.id === id);
  const [start] = started,
    [prompt] = sent();
  invariant(started.length === 1 && start?.model === "sonnet" && start.mode === "default");
  invariant(prompt?.id === id && prompt.text === expected && (!prompt.mode || prompt.mode === "default"));
  const { sessions: list } = WorkSessionList.parse(await read(await requester.api.get(sessions)));
  invariant(
    list.filter((s) => s.projectId === f.projectId && s.status !== "archived").length === 1 &&
      list.some((s) => s.id === id),
  );
  const row = await detail(requester.api, id);
  invariant(row.prompts.length === 1 && row.session.createdBy === requester.userId);
  return row;
}
const visibleCard = (page: Page, id: string) =>
  page.locator(`[data-message-id="${id}"]`).getByRole("region", { name: "Work Zone update", exact: true });
async function onSession(page: Page, id: string) {
  await expect(page).toHaveURL(`${web()}/work-zone/${id}`, cold);
  await expect(page.getByTestId("session-view")).toBeVisible(cold);
}

async function privateChannel(f: ArtifactProject, name: string) {
  const path = `${base}/channels`;
  const input = { name, visibility: "private" };
  const channel = ChannelSummary.parse(await read(await f.admin.post(path, { data: input })));
  invariant(channel.name === name && channel.visibility === "private");
  const id = channel.id;
  f.defer(async () => {
    await read(await f.admin.post(`${path}/${id}/archive`, { data: {} }));
  });
  for (const { userId } of [f.alex, f.owner, f.reviewer]) {
    await read(await f.admin.post(`${path}/${id}/members`, { data: { kind: "user", id: userId } }));
  }
  return { kind: "channel" as const, conversationId: id };
}

async function thread(api: APIRequestContext, conversationId: string) {
  const message = Message.parse(
    await read(
      await api.post(`${base}/conversations/${conversationId}/messages`, {
        data: { body: "Plan the next release.", clientMessageId: randomUUID() },
      }),
    ),
  );
  invariant(message.conversationId === conversationId && message.threadId === null);
  return { kind: "thread" as const, conversationId, threadRootId: message.id };
}

async function refusedDestination(
  f: ArtifactProject,
  input: KeyboardLaunch,
  runtime: "codex" | "claude-code",
) {
  const data = WorkLaunchReviewRequest.parse({
    operationId: randomUUID(),
    source: input.source,
    projectId: f.projectId,
    deviceId: f.deviceId,
    runtime,
    settings: { model: runtime === "codex" ? "gpt-6.1-sol" : "sonnet", permissionMode: "default" },
    task: input.task,
    readerIds: [f.alex.userId, f.owner.userId, ...input.guests.map((g) => g.userId)],
  });
  const response = await f.alex.api.post(`${sessions}/launch-review`, { data });
  expect(response.status()).toBe(404);
}

async function unavailableDestinations(f: ArtifactProject, input: KeyboardLaunch, checks: LaunchChecks) {
  const { DeviceList } = await import("../../packages/contracts/src/device.ts");
  await refusedDestination(f, input, "codex");
  checks.record("unavailable");
  await f.disconnect();
  await expect
    .poll(async () => {
      const { devices } = DeviceList.parse(await read(await f.owner.api.get(`${base}/devices`)));
      return devices.find((d) => d.id === f.deviceId)?.status;
    }, cold)
    .toBe("offline");
  await refusedDestination(f, input, "claude-code");
  checks.record("offline");
  await f.reconnect();
}

async function grantedStart(f: ArtifactProject, ready: Reviewed, lose: boolean) {
  const { page } = f.alex;
  await focusConfirmedLaunch(ready);
  if (!lose) {
    const [response] = await Promise.all([
      page.waitForResponse((r) => current(r, "POST", sessions)),
      page.keyboard.press("Enter"),
    ]);
    confirm(ready.review, response.request().postDataJSON());
    const id = launched(f, WorkSession.parse(await read(response)));
    await onSession(page, id);
    return id;
  }
  // Forward both copies to the real API. Drop the committed response at the transport boundary.
  const matcher = (url: URL) =>
    url.pathname === sessions && (url.origin === web() || url.origin === process.env.OCW_E2E_API_URL);
  let submitted = 0;
  let resolve!: (id: string) => void, reject!: (error: unknown) => void;
  const first = new Promise<string>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const hold = async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue();
    try {
      submitted++;
      confirm(ready.review, route.request().postDataJSON());
      const upstream = await Promise.all([
        route.fetch({ maxRedirects: 0, maxRetries: 0 }),
        route.fetch({ maxRedirects: 0, maxRetries: 0 }),
      ]);
      const one = WorkSession.parse(await read(upstream[0]));
      const two = WorkSession.parse(await read(upstream[1]));
      invariant(two.id === one.id);
      await route.abort("failed");
      resolve(launched(f, one));
    } catch (error) {
      reject(error);
      await route.abort("failed").catch(() => {});
    }
  };
  await page.route(matcher, hold);
  try {
    const [id, response] = await Promise.all([
      first,
      page.waitForResponse((r) =>
        current(r, "GET", `${base}/work-admissions/by-operation/${ready.review.operationId}`),
      ),
      page.keyboard.press("Enter"),
    ]);
    expect(submitted).toBe(1);
    const recovered = WorkAdmissionStatus.parse(await read(response));
    invariant(
      recovered.state === "activated" && recovered.activeSessionId === id && recovered.sessionId === id,
    );
    await onSession(page, id);
    return id;
  } finally {
    await page.unroute(matcher, hold);
  }
}

/** Drop the one committed owner POST and prevent the original document from completing its first poll. */
async function ownerReload(
  f: ArtifactProject,
  host: Host,
  source: WorkLaunchSource,
  label: string,
  admin: Guest,
) {
  const { page, api, userId } = f.owner;
  const input = keyboard(f, source, label, [admin], false, f.owner);
  await page.goto(web() + pathFor(source));
  const ready = await reviewLaunchWithKeys(input);
  await focusConfirmedLaunch(ready);
  const { operationId } = ready.review;
  const path = `${base}/work-admissions/by-operation/${operationId}`;
  const matches = (target: string) => (url: URL) =>
    url.pathname === target && (url.origin === web() || url.origin === process.env.OCW_E2E_API_URL);
  const status = matches(path);
  const create = matches(sessions);
  const committed = Promise.withResolvers<string>();
  let submissions = 0;
  const loseReply = async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue();
    submissions++;
    try {
      invariant(submissions === 1);
      confirm(ready.review, route.request().postDataJSON());
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
      committed.resolve(launched(f, WorkSession.parse(await read(response)), f.owner));
    } catch (error) {
      committed.reject(error);
    } finally {
      await route.abort("failed");
    }
  };
  const blockPoll = (route: Route) =>
    route.request().method() === "GET" ? route.abort("failed") : route.continue();
  await page.route(create, loseReply);
  await page.route(status, blockPoll);
  try {
    const [id] = await Promise.all([
      committed.promise,
      page.waitForEvent("requestfailed", {
        ...cold,
        predicate: (r) => r.method() === "GET" && status(new URL(r.url())),
      }),
      page.keyboard.press("Enter"),
    ]);
    await page.reload();
    invariant(
      await page.evaluate((operation) => {
        const keys = Object.keys(sessionStorage).filter((key) => key.startsWith("ocw.workZone.admission."));
        return keys.length === 1 && sessionStorage.getItem(keys[0]!) === operation;
      }, operationId),
    );
    await page.unroute(status, blockPoll);
    const [response] = await Promise.all([
      page.waitForResponse((r) => current(r, "GET", path), cold),
      page.goto(`${web()}/work-zone`),
    ]);
    const receipt = WorkLaunchStatus.parse(await read(response));
    invariant(
      "operationId" in receipt && receipt.operationId === operationId && receipt.activeSessionId === id,
    );
    await onSession(page, id);
    const row = await oneTurn(f, id, host, input.task, f.owner);
    invariant(row.prompts[0]?.operationId === operationId && row.prompts[0].authorUserId === userId);
    const found = soleLaunch(
      { source, organizationId: f.organizationId, initiatorId: userId, sessionId: id },
      await history(api, source),
      [],
    );
    invariant((await currentOrigin(api, found.id)).card.workCard?.sessionId === id);
    host.release();
    await declineWrite(f.owner, id);
    expect(submissions).toBe(1);
    invariant(
      await page.evaluate(
        () => !Object.keys(sessionStorage).some((key) => key.startsWith("ocw.workZone.admission.")),
      ),
    );
  } finally {
    host.release();
    await page.unroute(status, blockPoll);
    await page.unroute(create, loseReply);
  }
}

async function denyUnrelated(
  f: ArtifactProject,
  api: APIRequestContext,
  id: string,
  messageId: string,
  source: WorkLaunchSource,
) {
  for (const path of [
    originOf(messageId),
    bySession(id),
    `${bySession(id)}/artifacts`,
    `${base}/channels/${source.conversationId}`,
  ]) {
    expect((await api.get(path)).status()).toBe(404);
  }
  const list = await read(await api.get(sessions));
  invariant(!WorkSessionList.parse(list).sessions.some((item) => item.id === id));
  const notes = await read(await api.get(`${base}/notifications?filter=all&limit=50`));
  for (const payload of [notes, list])
    for (const value of [id, messageId, f.deviceName, f.file, source.conversationId]) {
      invariant(!JSON.stringify(payload).includes(value));
    }
}
type FollowReceipt = {
  requests: number;
  method: string;
  url: string;
  body: unknown;
  before: boolean | undefined;
  after: boolean | undefined;
  pressed: string | null;
  reply: { status: number; data: unknown } | null;
  failure: string | null;
};

export function checkFollowReceipt(
  target: { sessionId: string; on: boolean; api: string; origin: WorkLaunchAction["origin"] },
  observed: FollowReceipt,
) {
  const { sessionId, on, api, origin } = target;
  const { reply, failure, before, after, pressed, requests, method, url } = observed;
  invariant(requests === 1 && before === !on && after === on && pressed === String(on));
  invariant(method === (on ? "PUT" : "DELETE") && url === `${api}${bySession(sessionId)}/follow`);
  const body = WorkLaunchAction.parse(observed.body);
  invariant(
    body.origin.messageId === origin.messageId &&
      body.origin.generation === origin.generation &&
      body.origin.revision === origin.revision &&
      body.origin.version === origin.version,
  );
  if (reply) {
    invariant(reply.status === 200 && !failure);
    const result = WorkSessionFollow.parse(reply.data);
    invariant(result.following === on && result.sessionId === sessionId);
  } else invariant(failure === "net::ERR_ABORTED");
  return body;
}

// A card refresh can cancel the response between the headers and the body.
// Only a confirmed browser cancellation may take the existing no-body path.
// Never downgrade an HTTP denial or a malformed completed body to a cancellation.
export async function followResponse(
  response: Pick<Response, "status" | "json"> | null,
  failure: string | null,
): Promise<FollowReceipt["reply"]> {
  if (response) expect(response.status()).toBe(200);
  if (failure === "net::ERR_ABORTED") return null;
  invariant(response && failure === null);
  return { status: response.status(), data: await response.json() };
}

// A committed follow can reset the card and abort its fetch before a response arrives.
// Require the server and the button to change before attempting the duplicate.
export async function followFromCard(
  { page, api }: Pick<BrowserActor, "page" | "api">,
  id: string,
  messageId: string,
  on: boolean,
  generation: string,
) {
  const baseURL = process.env.OCW_E2E_API_URL;
  invariant(baseURL);
  const button = (active: boolean) =>
    visibleCard(page, messageId).getByRole("button", {
      name: active ? "Unfollow" : "Follow",
      exact: true,
    });
  const path = `${bySession(id)}/follow`;
  const method = on ? "PUT" : "DELETE";
  const before = (await detail(api, id)).following;
  invariant(before === !on);
  const { origin, card } = await currentOrigin(api, messageId);
  invariant(origin.generation === generation && card.workCard?.sessionId === id && card.following === before);
  await expect(button(!on)).toHaveAttribute("aria-pressed", String(!on), cold);
  const done = new WeakSet<Request>();
  const complete = (r: Request) => {
    done.add(r);
  };
  const matches = (r: Request) => r.method() === method && r.url() === baseURL + path;
  let requests = 0;
  const count = (r: Request) => {
    if (matches(r)) requests++;
  };
  page.on("request", count);
  page.on("requestfinished", complete);
  page.on("requestfailed", complete);
  try {
    const [request] = await Promise.all([
      page.waitForRequest(matches, cold),
      button(!on).press("Enter", cold),
    ]);
    const command: unknown = request.postDataJSON();
    await expect.poll(async () => (await detail(api, id)).following, cold).toBe(on);
    await expect(button(on)).toHaveAttribute("aria-pressed", String(on), cold);
    await expect.poll(() => done.has(request), cold).toBe(true);
    const response = request.existingResponse();
    const failure = request.failure()?.errorText ?? null;
    const body = checkFollowReceipt(
      { sessionId: id, on, api: baseURL, origin },
      {
        requests,
        before,
        method: request.method(),
        url: request.url(),
        body: command,
        after: (await detail(api, id)).following,
        pressed: await button(on).getAttribute("aria-pressed", cold),
        reply: await followResponse(response, failure),
        failure,
      },
    );
    const replay = await api.fetch(path, { method, data: body, maxRedirects: 0 });
    const duplicate = WorkSessionFollow.parse(await read(replay));
    invariant(duplicate.following === on && duplicate.sessionId === id);
    expect((await detail(api, id)).following).toBe(on);
    await expect(button(on)).toHaveAttribute("aria-pressed", String(on), cold);
    expect(requests).toBe(1);
  } finally {
    page.off("request", count);
    page.off("requestfinished", complete);
    page.off("requestfailed", complete);
  }
}

async function launchActions(
  f: ArtifactProject,
  id: string,
  messageId: string,
  source: WorkLaunchSource,
  checks: LaunchChecks,
  generation: string,
) {
  const { page, api } = f.reviewer;
  const card = visibleCard(page, messageId);
  const path = `${originOf(messageId)}/open`;
  await followFromCard(f.reviewer, id, messageId, true, generation);
  checks.record("follow");
  const [response] = await Promise.all([
    page.waitForResponse((r) => current(r, "POST", path)),
    card.getByRole("button", { name: "Open session", exact: true }).press("Enter"),
  ]);
  const command = WorkLaunchAction.parse(response.request().postDataJSON());
  invariant(command.origin.messageId === messageId);
  invariant(WorkLaunchOpen.parse(await read(response)).sessionId === id);
  await onSession(page, id);
  const { showDetails } = await import("./session-controls.ts");
  await showDetails(page);
  await expect(
    page.getByTestId("session-details").getByRole("button", { name: "Unfollow", exact: true }),
  ).toBeVisible(cold);
  checks.record("open");
  await page.goto(web() + pathFor(source));
  await followFromCard(f.reviewer, id, messageId, false, generation);
  checks.record("unfollow");
  const { origin } = await currentOrigin(api, messageId);
  const stale = { origin: { ...origin, generation: randomUUID() } };
  expect((await api.post(path, { data: stale })).status()).toBe(404);
  expect((await api.put(`${bySession(id)}/follow`, { data: stale })).status()).toBe(404);
  expect((await detail(api, id)).following).toBe(false);
  checks.record("staleAction");
  await read(await api.post(`${base}/channels/${source.conversationId}/leave`, { data: {} }));
  expect((await api.get(originOf(messageId))).status()).toBe(404);
  expect((await api.post(path, { data: { origin } })).status()).toBe(404);
  expect((await api.put(`${bySession(id)}/follow`, { data: { origin } })).status()).toBe(404);
  await expect(card.getByRole("button", { name: /^(?:Open session|Follow|Unfollow)$/u })).toHaveCount(
    0,
    cold,
  );
  await expect(card.getByText(f.deviceName, { exact: true })).toHaveCount(0, cold);
  expect((await detail(api, id)).following).toBe(false);
  checks.record("lostAccess");
}

export function assertThreadPair(
  target: LaunchTarget & { threadSession: string },
  main: readonly unknown[],
  replies: readonly unknown[],
  elsewhere: readonly unknown[],
) {
  invariant(target.source.kind === "thread" && target.sessionId !== target.threadSession);
  const channel = soleLaunch(
    { ...target, source: { kind: "channel", conversationId: target.source.conversationId } },
    main,
    [...replies, ...elsewhere],
  );
  const reply = soleLaunch({ ...target, sessionId: target.threadSession }, replies, [...main, ...elsewhere]);
  invariant(reply.id !== channel.id && reply.card.workCard?.generation !== channel.card.workCard?.generation);
  return reply.id;
}

async function outsider(f: ArtifactProject) {
  const { apiAs, ensureMember } = await import("./actors.ts");
  const person = { email: `outsider-${randomUUID()}@ocw.test`, name: "Morgan", password: randomUUID() };
  const userId = await ensureMember(f.admin, person, "developer");
  f.defer(async () => {
    await read(await f.admin.post(`${base}/members/${userId}/deactivate`, { data: {} }));
  });
  const api = await apiAs(person);
  f.defer(() => api.dispose());
  return api;
}

// A subscribed socket, its actual close and the next subscription are
// observable without intercepting the transport or retaining message frames.
export function launchSubscription(payload: string | Buffer, conversationId: string) {
  if (typeof payload !== "string" || !payload.startsWith("{")) return false;
  try {
    const frame = ServerFrame.safeParse(JSON.parse(payload)).data;
    return frame?.op === "subscribed" && frame.topic === `conv:${conversationId}`;
  } catch {
    return false;
  }
}

// Check the public invalidation, never use its contents as the card projection.
export function launchNoticeId(payload: string | Buffer, source: WorkLaunchSource) {
  if (typeof payload !== "string" || !payload.startsWith("{")) return;
  try {
    const frame = ServerFrame.safeParse(JSON.parse(payload)).data;
    if (
      frame?.op !== "ev" ||
      frame.type !== "message.created" ||
      frame.topic !== `conv:${source.conversationId}`
    )
      return;
    const data = frame.data;
    if (!data || typeof data !== "object" || !("workCard" in data)) return;
    const marker = WorkCardInvalidation.safeParse(data.workCard).data;
    const row = MessageCreatedEvent.safeParse(data).data?.message;
    if (
      marker &&
      row &&
      marker.messageId === row.id &&
      row.seq === frame.seq &&
      row.conversationId === source.conversationId &&
      row.threadId === (source.kind === "thread" ? source.threadRootId : null) &&
      row.authorKind === "system" &&
      row.authorId === null &&
      row.status === "sent" &&
      row.body === "Work Zone update" &&
      !row.card &&
      !row.deletedAt
    )
      return row.id;
  } catch {
    return;
  }
}

function channelConnection(page: Page, source: WorkLaunchSource) {
  const { conversationId } = source;
  const path =
    source.kind === "thread"
      ? `${base}/messages/${source.threadRootId}/thread`
      : `${base}/conversations/${conversationId}/messages`;
  let notice: string | undefined;
  let read = false,
    ok = false,
    projected = false;
  const seen = { subscribed: 0, closed: 0 };
  page.on("websocket", (socket) => {
    let ordinal = 0;
    socket.on("framereceived", ({ payload }) => {
      if (!ordinal && launchSubscription(payload, conversationId)) ordinal = ++seen.subscribed;
      if (ordinal && !notice) notice = launchNoticeId(payload, source);
    });
    socket.on("close", () => {
      if (ordinal) seen.closed = Math.max(seen.closed, ordinal);
    });
  });
  page.on("response", async (response) => {
    if (projected || !notice || !current(response, "GET", path)) return;
    read = true;
    if (response.status() !== 200) return;
    ok = true;
    // A superseded request can be cancelled before the browser receives its body.
    const data: unknown = await response.json().catch(() => null);
    const rows =
      source.kind === "thread"
        ? ThreadResponse.safeParse(data).data?.replies
        : MessagePage.safeParse(data).data?.messages;
    if (rows?.some((m) => m.id === notice && m.card?.workCard?.kind === "launch")) projected = true;
  });
  return {
    seen,
    async verify(id: string) {
      await expect.poll(() => notice === id, cold).toBe(true);
      const row = page.locator(`[data-message-id="${id}"]`);
      await expect(row).toHaveCount(1, cold);
      await expect.poll(() => read, cold).toBe(true);
      await expect.poll(() => ok, cold).toBe(true);
      await expect.poll(() => projected, cold).toBe(true);
      await expect(row.locator('section[aria-label="Work Zone update"]')).toHaveCount(1, cold);
    },
  };
}

async function channelJourney(f: ArtifactProject, host: Host, checks: LaunchChecks) {
  const { authorizeProjectLaunch } = await import("./work-zone-projects.ts");
  const administratorSeat = await administrator(f);
  const name = `launch-${randomUUID().slice(0, 10)}`;
  const channel = await privateChannel(f, name);
  // Exact duplicate names are rejected within one organization. Both legal neighbours have identical roots.
  const duplicate = await f.admin.post(`${base}/channels`, { data: { name, visibility: "private" } });
  expect(duplicate.status()).toBe(409);
  invariant(ApiError.parse(await duplicate.json()).error.code === "channel_exists");
  const near = await privateChannel(f, name.replace("-", "_"));
  const first = await thread(f.alex.api, channel.conversationId);
  const second = await thread(f.alex.api, channel.conversationId);
  const third = await thread(f.alex.api, near.conversationId);

  const unrelated = await outsider(f);
  const invitees = [administratorSeat, { userId: f.reviewer.userId, displayName: f.reviewer.name }];
  const initial = keyboard(f, channel, `#${name}`, invitees, false);
  await unavailableDestinations(f, initial, checks);
  const grant = await authorizeProjectLaunch(f.owner.api, f, "claude-code", "default");
  f.defer(async () => {
    await read(
      await f.owner.api.delete(`${base}/devices/${f.deviceId}/work-host-grants/${grant.id}`, {
        data: { keyGeneration: grant.keyGeneration, expectedRevision: grant.revision },
      }),
    );
  });

  await boundLaunchAudience(f, administratorSeat, initial);
  let original: string | undefined;
  for (const source of [channel, first]) {
    const kind = source.kind;
    const input = keyboard(f, source, `#${name}`, invitees, false);
    const { page: observer, api } = f.reviewer;
    const delivery = channelConnection(observer, source);
    const connection = delivery.seen;
    const url = web() + pathFor(source);
    await Promise.all([observer.goto(url), input.page.goto(url)]);
    await expect(entryButton({ ...input, page: observer })).toBeVisible(cold);
    await expect.poll(() => connection.subscribed > connection.closed, cold).toBe(true);
    if (kind === "channel") {
      await checkLaunchEscape(input);
      const discarded = await reviewLaunchWithKeys(input);
      await backFromLaunch(discarded);
      invariant(host.starts.length === 0 && (await history(api, source)).every((row) => !row.card?.workCard));
    }

    const ready = await reviewLaunchWithKeys(input);
    if (kind === "thread") await inspectLaunchText(ready);
    const id = await grantedStart(f, ready, kind === "channel");
    try {
      await oneTurn(f, id, host, input.task);
      const elsewhere = (
        await Promise.all(
          [channel, first, second, near, third].filter((s) => s !== source).map((s) => history(api, s)),
        )
      ).flat();
      const found = soleLaunch(
        { source, organizationId: f.organizationId, initiatorId: f.alex.userId, sessionId: id },
        await history(api, source),
        elsewhere,
      );
      await delivery.verify(found.id);
      const card = visibleCard(observer, found.id);
      await expect(card).toHaveCount(1, cold);
      await expect(card).toContainText(f.deviceName, cold);
      await expect(card.getByRole("status")).toHaveText(/^(?:Ready|Running|Starting)$/u, cold);
      host.release();
      await declineWrite(f.alex, id, card);
      await expect(card.getByRole("status")).toHaveText("Turn complete", cold);
      expect(onSource({ ...input, page: observer })).toBe(true);
      const fresh = await currentOrigin(api, found.id);
      invariant(
        fresh.card.workCard?.sessionId === id &&
          fresh.card.statusLabel === "Turn complete" &&
          fresh.origin.generation === found.card.workCard?.generation &&
          fresh.origin.version >= found.card.version,
      );

      const total = kind === "channel" ? 1 : 2;
      invariant(host.starts.length === total && host.prompts.length === total);
      checks.record(kind);
      await denyUnrelated(f, unrelated, id, found.id, source);
      if (kind === "channel") {
        checks.record("live");
        checks.record("replay");
        const row = observer.locator(`[data-message-id="${found.id}"]`);
        await expect.poll(() => connection.subscribed > connection.closed, cold).toBe(true);
        const active = connection.subscribed;
        const documentStart = await observer.evaluate(() => performance.timeOrigin);
        await f.reviewer.context.setOffline(true);
        try {
          await expect.poll(() => connection.closed, cold).toBe(active);
          // BootstrapLive strips the projection from history immediately on disconnect.
          await expect(row.getByText("Work Zone update", { exact: true })).toBeVisible(cold);
          await expect(card).toHaveCount(0);
          await expect(row.getByRole("button", { name: /^(?:Open session|Follow|Unfollow)$/u })).toHaveCount(
            0,
          );
          await expect(row).not.toContainText(f.deviceName);
          await expect(row).not.toContainText("Turn complete");
        } finally {
          await f.reviewer.context.setOffline(false);
        }
        await expect.poll(() => connection.subscribed, cold).toBeGreaterThan(active);
        await expect(card.getByRole("status")).toHaveText("Turn complete", cold);
        await expect(card).toContainText(f.deviceName, cold);
        invariant((await observer.evaluate(() => performance.timeOrigin)) === documentStart);
        checks.record("reconnect");
      } else {
        invariant(original);
        const others = (await Promise.all([second, near, third].map((s) => history(api, s)))).flat();
        invariant(
          assertThreadPair(
            {
              source,
              organizationId: f.organizationId,
              initiatorId: f.alex.userId,
              sessionId: original,
              threadSession: id,
            },
            await history(api, channel),
            await history(api, first),
            others,
          ) === found.id,
        );
        checks.record("otherOrigins");
        checks.record("unrelated");
        await launchActions(f, id, found.id, source, checks, fresh.origin.generation);
      }
      // Every subsequent launch must wait for this host to release the previous checkout.
      await read(await f.alex.api.post(`${bySession(id)}/archive`, { data: {} }));
      await expect.poll(() => host.stops.includes(id), cold).toBe(true);
      await expect.poll(async () => (await detail(f.alex.api, id)).session.status, cold).toBe("archived");
      if (kind === "channel") {
        original = id;
        host.hold();
      }
    } finally {
      if (!original || kind === "thread") host.release();
    }
  }
  host.hold();
  await ownerReload(f, host, near, `#${name.replace("-", "_")}`, administratorSeat);
}
export async function exerciseLaunchCards(browser: Browser, project: Viewport, checks: LaunchChecks) {
  return withLaunchProof("web", async () => {
    const { withArtifactProject } = await import("./artifact-browser.ts");
    const host = observedHost();
    await withArtifactProject(
      browser,
      project === "mobile" ? 390 : 1440,
      (f) => channelJourney(f, host, checks),
      { runtime: host.runtime, manageStorage: false },
    ).finally(host.release);
  });
}

type AiReturn = Omit<LaunchTarget, "source"> & {
  conversationId: string;
  item: Pick<SessionArtifactItem, "artifactId" | "version" | "filename" | "sizeBytes" | "aiOrigin">;
  receipt: PostArtifactResultResponse;
};
/** Validate the independently observed launch, result and listed revision as one authorized reader. */
export function assertAiReturn(target: AiReturn, rows: readonly unknown[]) {
  const { conversationId, organizationId, sessionId, initiatorId, receipt, item } = target;
  const launch = soleLaunch(
    { organizationId, source: { kind: "ai_chat", conversationId }, sessionId, initiatorId },
    rows,
    [],
  );
  const source = item.aiOrigin;
  invariant(
    source &&
      source.conversationId === conversationId &&
      source.messageId === launch.id &&
      source.generation === launch.card.workCard?.generation,
  );
  const matches = rows
    .map((raw) => Message.parse(raw))
    .filter((row) => row.card?.workCard?.kind === "result");
  const result = matches[0];
  invariant(
    matches.length === 1 &&
      result &&
      result.id === receipt.messageId &&
      result.organizationId === organizationId &&
      result.conversationId === conversationId &&
      result.threadId === null &&
      result.authorKind === "system" &&
      result.authorId === null &&
      result.body === "Work Zone update" &&
      !result.deletedAt &&
      result.status === "sent",
  );
  const { card } = result;
  invariant(
    card?.platformOwned &&
      card.kind === "artifact" &&
      card.title === item.filename &&
      card.fields.some(
        (field) => field.label === "Size" && field.value === `${String(item.sizeBytes)} bytes`,
      ),
  );
  const binding = card.workCard;
  invariant(
    binding?.kind === "result" &&
      binding.initiatorId === initiatorId &&
      binding.sessionId === sessionId &&
      binding.generation === receipt.generation &&
      binding.artifactId === item.artifactId &&
      binding.artifactVersion === item.version,
  );
  return result.id;
}

const requests = `${base}/work-admissions`;
const chatPath = (id: string) => `${base}/ai-chats/${id}`;
const aiSummary = "Review the release schedule.";
const reviewedSummary = "Include the target date and the owner's decision.";
const excluded = "This separate sentence must stay in the chat.";

async function snapshot(api: APIRequestContext, chatId: string) {
  const chat = AiChatSnapshot.parse(await read(await api.get(chatPath(chatId))));
  invariant(
    chat.chat.id === chatId &&
      !chat.hasMore &&
      !chat.running &&
      !chat.queue?.running &&
      !chat.queue?.pending.length &&
      !chat.messages.some((row) => row.authorKind === "agent"),
  );
  return chat;
}
async function noAnswers(f: ArtifactProject, conversationId: string) {
  const { artifactGenerationCount } = await import("./artifact-receipts.ts");
  expect(await artifactGenerationCount(conversationId, f.alex.userId)).toBe(0);
  for (const person of [f.alex, f.reviewer]) {
    const usage = AiUsageToday.parse(await read(await person.api.get(`${base}/me/ai-usage/today`)));
    expect(usage.orgKey.generations + usage.chatgptPlan.generations).toBe(0);
  }
}
async function grantChat(f: ArtifactProject, chatId: string, userId: string) {
  const level = userId === f.reviewer.userId ? "chat" : "view";
  const result = AiChatGrant.parse(
    await read(
      await f.alex.api.post(`${chatPath(chatId)}/grants`, {
        data: { subject: { kind: "user", id: userId }, level },
      }),
      201,
    ),
  );
  invariant(
    result.subject.kind === "user" &&
      result.subject.id === userId &&
      result.level === level &&
      result.chatId === chatId,
  );
  return result.id;
}
export function checkAiFileReview(
  userId: string,
  readers: readonly Pick<Reader, "userId" | "creator" | "sourceAccess" | "permissions">[],
  canDownload: boolean,
) {
  const creators = readers.filter((r) => r.creator);
  const creator = creators[0];
  invariant(creators.length === 1 && creator?.userId === userId && creator.sourceAccess === "owner");
  for (const required of [G.FULL_CONTROL, G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE])
    invariant(creator.permissions.includes(required));
  invariant(creator.permissions.includes(G.FILES_DOWNLOAD) === canDownload);
  for (const reader of readers.filter((r) => !r.creator))
    invariant(
      reader.userId !== userId &&
        !reader.permissions.some((p) => p === G.FULL_CONTROL || p.startsWith("work_session.files_")),
    );
}

async function aiSource(f: ArtifactProject, canDownload: boolean) {
  const admin = await administrator(f);
  await boundLaunchAudience(f, admin);
  const { artifactRule } = await import("./artifact-browser.ts");
  // Only the session creator can manage the private publication and return a result.
  for (const permission of [G.FULL_CONTROL, G.FILES_REQUEST, G.FILES_SHARE] as const)
    await artifactRule(f, f.alex.userId, f.unitId, permission);
  const allowDownload = () => artifactRule(f, f.alex.userId, f.unitId, G.FILES_DOWNLOAD);
  const revoke = canDownload ? await allowDownload() : undefined;
  const draft = await read(await f.alex.api.post(`${base}/ai-chats/drafts`, { data: {} }), 201);
  invariant(draft && typeof draft === "object" && "id" in draft);
  const conversationId = Id.parse(draft.id);
  const source = { kind: "ai_chat" as const, conversationId };
  const path = chatPath(conversationId);
  const hostGrant = await grantChat(f, conversationId, f.owner.userId);
  await grantChat(f, conversationId, admin.userId);
  await grantChat(f, conversationId, f.reviewer.userId);
  const data = {
    clientMessageId: randomUUID(),
    body: `${aiSummary} ${excluded}`,
    askAi: false,
    model: { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" },
  };
  const sent = AiPostedMessageResponse.parse(
    await read(await f.reviewer.api.post(`${path}/messages`, { data }), 202),
  );
  invariant(
    sent.chat.id === conversationId &&
      sent.userMessage.authorId === f.reviewer.userId &&
      !sent.addressing.addressed &&
      !sent.addressing.generationId &&
      !sent.addressing.skipReason,
  );
  const title = "Release schedule";
  await read(await f.alex.api.patch(path, { data: { title } }));
  const before = await snapshot(f.alex.api, conversationId);
  invariant(
    before.chat.title === title &&
      before.messages.some((row) => row.id === sent.userMessage.id && row.body === data.body),
  );
  await noAnswers(f, conversationId);
  const guests: Guest[] = [admin];
  if (canDownload) guests.push({ userId: f.reviewer.userId, displayName: f.reviewer.name });
  const input = keyboard(f, source, title, guests, true);
  const validate = input.verify;
  input.ai = { proposal: aiSummary, edited: reviewedSummary };
  input.verify = async (review) => {
    await validate(review);
    invariant(
      review.tainted &&
        review.attribution.length === 1 &&
        review.attribution[0]?.messageId === sent.userMessage.id &&
        review.attribution[0].author.kind === "user" &&
        review.attribution[0].author.userId === f.reviewer.userId,
    );
    invariant(
      review.omitted.length === (canDownload ? 0 : 1) &&
        (canDownload || review.omitted[0]?.userId === f.reviewer.userId),
    );
    checkAiFileReview(f.alex.userId, review.readers, canDownload);
    for (const reader of review.readers.filter((r) => !r.creator)) {
      if (reader.host) invariant(reader.sourceAccess === "view" && reader.template === "viewer");
    }
  };
  return { conversationId, path, source, hostGrant, input, allowDownload, revoke };
}
type Handoff = Awaited<ReturnType<typeof aiSource>>;

async function pendingReceipt(f: ArtifactProject, draft: WorkSessionDraft, review: WorkLaunchReview) {
  invariant(
    draft.state === "pending" &&
      draft.revision === 1 &&
      draft.expiresAt === review.expiresAt &&
      review.requiresHostConsent,
  );
  const { requests: pending } = WorkAdmissionList.parse(await read(await f.owner.api.get(requests)));
  const row = pending[0];
  invariant(
    pending.length === 1 &&
      row?.requestId === draft.requestId &&
      row.requesterId === f.alex.userId &&
      row.projectId === f.projectId &&
      row.deviceId === f.deviceId &&
      row.runtime === review.runtime &&
      row.permissionMode === review.settings.permissionMode &&
      row.expiresAt === review.expiresAt &&
      row.revision === 1,
  );
  expect((await f.alex.api.get(bySession(draft.sessionId))).status()).toBe(404);
  expect(
    (
      await f.alex.api.post(`${requests}/${draft.requestId}/decision`, {
        data: { decision: "accept", expectedRevision: 1 },
      })
    ).status(),
  ).toBe(404);
}

async function requestHandoff(f: ArtifactProject, chat: Handoff, host: Host, visual: boolean) {
  const { input, conversationId } = chat;
  const { page, api } = f.alex;
  await page.goto(web() + pathFor(chat.source));
  const ready = await reviewLaunchWithKeys(input);
  if (visual) await inspectLaunchText(ready);
  const { review } = ready;
  invariant(!host.starts.length && !host.prompts.length && review.summary === reviewedSummary);
  await noAnswers(f, conversationId);
  const view = await snapshot(api, conversationId);
  invariant(!view.messages.some((m) => m.card?.workCard));
  await focusConfirmedLaunch(ready);
  const [response] = await Promise.all([
    page.waitForResponse((r) => current(r, "POST", sessions)),
    page.keyboard.press("Enter"),
  ]);
  const body = confirm(review, response.request().postDataJSON());
  const draft = WorkSessionDraft.parse(await read(response, 202));
  await checkLaunchWaiting(ready);
  await pendingReceipt(f, draft, review);
  const retained = await page.evaluate(
    ({ operationId, task, summary }) => {
      const keys = Object.keys(sessionStorage).filter((key) => key.startsWith("ocw.workZone.admission."));
      return (
        keys.length === 1 &&
        sessionStorage.getItem(keys[0]!) === operationId &&
        !Object.values(sessionStorage).some((v) => String(v).includes(task) || String(v).includes(summary))
      );
    },
    { operationId: body.operationId, task: review.task, summary: reviewedSummary },
  );
  invariant(retained);
  return { draft, body, ready };
}

async function deviceDecision(f: ArtifactProject, draft: WorkSessionDraft, decision: "accept" | "reject") {
  const { page } = f.owner;
  await page.goto(`${web()}/settings/devices`);
  const row = page.getByTestId("device-card").filter({ hasText: f.deviceName }).getByTestId("host-request");
  await expect(row).toHaveCount(1, cold);
  for (const label of [f.projectName, f.alex.name, "Claude Code", "Ask first"])
    await expect(row).toContainText(label, cold);
  const text = await row.textContent();
  invariant(
    text && ![draft.sessionId, reviewedSummary, aiSummary, excluded].some((value) => text.includes(value)),
  );
  const [answer] = await Promise.all([
    page.waitForResponse((r) => current(r, "POST", `${requests}/${draft.requestId}/decision`)),
    row
      .getByRole("button", { name: decision === "accept" ? "Approve once" : "Decline", exact: true })
      .press("Enter"),
  ]);
  expect(answer.status()).toBe(200);
  await expect(row).toHaveCount(0, cold);
}

async function approveHandoff(
  f: ArtifactProject,
  chat: Handoff,
  host: Host,
  checks: LaunchChecks,
  positive: boolean,
) {
  const { draft, body, ready } = await requestHandoff(f, chat, host, positive);
  const { page, api } = f.alex;
  const wait = page.waitForResponse((r) => current(r, "GET", `${requests}/by-operation/${body.operationId}`));
  // The ordinary Work Zone shell owns recovery across navigation and reload.
  await page.reload();
  await page.goto(`${web()}/work-zone`);
  const recovered = WorkAdmissionStatus.parse(await read(await wait));
  invariant(
    recovered.sessionId === draft.sessionId &&
      recovered.requestId === draft.requestId &&
      recovered.state === "pending",
  );
  await expect(page.getByTestId("launch-request")).toContainText("Waiting for the device owner", cold);
  await expect(page.getByTestId("session-view")).toHaveCount(0);
  invariant(host.prompts.length === 0 && host.starts.length === 0);
  if (positive) checks.record("review");
  await deviceDecision(f, draft, "accept");
  await onSession(page, draft.sessionId);
  const active = WorkAdmissionStatus.parse(await read(await api.get(`${requests}/${draft.requestId}`)));
  invariant(
    active.state === "activated" && active.activeSessionId === draft.sessionId && active.revision === 4,
  );
  const id = launched(f, (await detail(api, draft.sessionId)).session);
  try {
    await oneTurn(f, id, host, workLaunchPrompt(ready.review.task, reviewedSummary));
    invariant(host.prompts.every((p) => !p.text.includes(aiSummary) && !p.text.includes(excluded)));
    const delegated = await detail(f.owner.api, id);
    invariant(!delegated.viewerCan?.some((action) => action.startsWith("work_session.files_")));
    if (positive) {
      const reader = await detail(f.reviewer.api, id);
      invariant(!reader.viewerCan?.some((action) => action.startsWith("work_session.files_")));
    }
  } finally {
    host.release();
  }
  await declineWrite(f.alex, id);
  await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", cold);
  await expect.poll(async () => (await detail(api, id)).prompts[0]?.status, cold).toBe("completed");
  const fresh = await snapshot(api, chat.conversationId);
  const launch = soleLaunch(
    { source: chat.source, organizationId: f.organizationId, initiatorId: f.alex.userId, sessionId: id },
    fresh.messages,
    [],
  );
  if (positive) checks.record("approval");
  return { id, launch };
}

type Expiry = {
  operationId: string;
  draft: WorkSessionDraft;
  closed: WorkAdmissionStatus;
  now: number;
};

function checkExpiry({ draft, closed, now }: Expiry, raw: unknown) {
  const status = WorkAdmissionStatus.parse(raw);
  invariant(
    draft.state === "pending" &&
      draft.revision === 1 &&
      closed.requestId === draft.requestId &&
      closed.sessionId === draft.sessionId &&
      closed.state === "expired" &&
      closed.revision === 2 &&
      !closed.activeSessionId &&
      Date.parse(closed.expiresAt) < Date.parse(draft.expiresAt) &&
      Date.parse(closed.expiresAt) <= now &&
      status.requestId === closed.requestId &&
      status.sessionId === closed.sessionId &&
      status.state === closed.state &&
      status.revision === closed.revision &&
      status.expiresAt === closed.expiresAt &&
      !status.activeSessionId,
  );
}

export function checkExpiredReceipt(intent: Expiry, path: string, raw: unknown) {
  invariant(path === `${requests}/by-operation/${Id.parse(intent.operationId)}`);
  checkExpiry(intent, raw);
}

// The disposable clock fixture changes the stored deadline. The original dialog
// must reject this change. Only a fresh read of the same operation can recover it.
async function recoverExpired(ready: Reviewed, draft: WorkSessionDraft, closed: WorkAdmissionStatus) {
  const { dialog, review } = ready;
  const page = dialog.page();
  const { operationId } = review;
  const intent = { operationId, draft, closed, now: Date.now() };
  const panel = dialog.getByTestId("launch-request");
  const wait = (route: string) => page.waitForResponse((r) => current(r, "GET", route), cold);
  const poll = await wait(`${requests}/${draft.requestId}`);
  checkExpiry(intent, await read(poll));
  await expect(dialog.getByRole("alert")).toHaveText("Could not check the request. We’ll try again.", cold);
  await expect(panel).toContainText("Waiting for the device owner");
  await expect(dialog.locator("time")).toHaveAttribute("datetime", draft.expiresAt);
  await expect(dialog.getByRole("button", { name: "Withdraw request" })).toHaveCount(0);
  await expect(dialog).not.toContainText(review.task);
  if (review.summary) await expect(dialog).not.toContainText(review.summary);
  await expect(page.getByTestId("session-view")).toHaveCount(0);

  let repeated = false;
  const watch = (request: Request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === sessions) repeated = true;
  };
  page.on("request", watch);
  try {
    await page.reload();
    const [answer] = await Promise.all([
      wait(`${requests}/by-operation/${operationId}`),
      page.goto(`${web()}/work-zone`),
    ]);
    const url = new URL(answer.url());
    checkExpiredReceipt(intent, url.pathname + url.search, await read(answer));
    await expect(panel).toContainText("Your request expired", cold);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Withdraw request" })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Retry request" })).toHaveCount(0);
    await expect(dialog.getByRole("textbox")).toHaveCount(0);
    await expect(dialog).not.toContainText(review.task);
    if (review.summary) await expect(dialog).not.toContainText(review.summary);
    await expect(page.getByTestId("session-view")).toHaveCount(0);
    invariant(!repeated);
  } finally {
    page.off("request", watch);
  }
}

type Refusal =
  | "rejected"
  | "withdrawn"
  | "expired"
  | "hostReplaced"
  | "actorDisabled"
  | "sourceEdited"
  | "membershipRemoved";
async function staleHandoff(
  f: ArtifactProject,
  chat: Handoff,
  host: Host,
  reason: Refusal,
  checks: LaunchChecks,
) {
  // Owner and requester get independent login contexts. Every failure starts with a real, current review.
  const { draft, ready } = await requestHandoff(f, chat, host, false);
  const path = `${requests}/${draft.requestId}`;
  const accept = () =>
    f.owner.api.post(`${path}/decision`, { data: { decision: "accept", expectedRevision: 1 } });
  const { dialog } = ready;
  const denied = async () => {
    invariant(!host.starts.length && !host.prompts.length);
    for (const who of [f.owner.api, f.admin])
      expect((await who.get(bySession(draft.sessionId))).status()).toBe(404);
  };
  if (reason === "actorDisabled") {
    const member = `${base}/members/${f.alex.userId}`;
    await read(await f.admin.post(`${member}/deactivate`, { data: {} }));
    try {
      expect((await accept()).status()).toBe(404);
      expect((await f.alex.api.get(`${base}/me`)).status()).toBe(401);
      await denied();
    } finally {
      // Restore the synthetic account so the disposable project can unwind its own resources.
      await read(await f.admin.post(`${member}/reactivate`, { data: {} }));
    }
    const close = await f.owner.api.post(`${path}/decision`, {
      data: { decision: "reject", expectedRevision: 1 },
    });
    expect([200, 404]).toContain(close.status());
    checks.record(reason);
    return;
  }
  if (reason === "rejected") await deviceDecision(f, draft, "reject");
  else if (reason === "withdrawn") {
    const [reply] = await Promise.all([
      f.alex.page.waitForResponse((r) => current(r, "DELETE", path)),
      dialog.getByRole("button", { name: "Withdraw request", exact: true }).press("Enter"),
    ]);
    expect(reply.status()).toBe(200);
  } else if (reason === "expired") {
    const { expireArtifactAdmission } = await import("./artifact-receipts.ts");
    await expireArtifactAdmission({
      admissionId: draft.requestId,
      sessionId: draft.sessionId,
      requesterId: f.alex.userId,
    });
    expect((await accept()).status()).toBe(409);
  } else {
    if (reason === "hostReplaced") {
      await f.disconnect();
      await f.reconnect();
    } else if (reason === "sourceEdited") {
      // AI chat messages are immutable to generic edit clients. Renaming the origin changes its actual source revision.
      await read(await f.alex.api.patch(chat.path, { data: { title: "Updated milestones" } }));
      invariant((await snapshot(f.alex.api, chat.conversationId)).chat.title === "Updated milestones");
    } else {
      expect((await f.alex.api.delete(`${chat.path}/grants/${chat.hostGrant}`)).status()).toBe(204);
      expect((await f.owner.api.get(chat.path)).status()).toBe(404);
    }
    // Acceptance records the independent owner's decision. Promotion must still refuse the stale review.
    expect((await accept()).status()).toBe(200);
  }
  const expected =
    reason === "withdrawn" || reason === "expired" || reason === "rejected" ? reason : "failed";
  const labels = {
    withdrawn: "You withdrew this request",
    expired: "Your request expired",
    rejected: "The device owner declined your request",
    failed: "Your session could not start",
  };
  const closed = WorkAdmissionStatus.parse(await read(await f.alex.api.get(path)));
  invariant(
    closed.sessionId === draft.sessionId &&
      closed.state === expected &&
      closed.revision === (expected === "failed" ? 4 : 2) &&
      !closed.activeSessionId,
  );
  if (expected !== "failed") expect((await accept()).status()).toBe(404);
  await denied();
  if (expected === "expired") {
    await recoverExpired(ready, draft, closed);
    await denied();
    await noAnswers(f, chat.conversationId);
  }
  await expect(dialog.getByTestId("launch-request")).toContainText(labels[expected], cold);
  await expect(dialog.getByRole("button", { name: "Withdraw request" })).toHaveCount(0);
  await f.alex.page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  const after = await snapshot(f.alex.api, chat.conversationId);
  invariant(!after.messages.some((row) => row.card?.workCard));
  if (reason === "membershipRemoved")
    chat.hostGrant = await grantChat(f, chat.conversationId, f.owner.userId);
  if (reason === "sourceEdited")
    await read(await f.alex.api.patch(chat.path, { data: { title: chat.input.label } }));
  checks.record(reason);
}

const artifactPath = (sessionId: string, artifactId: string) =>
  `${bySession(sessionId)}/artifacts/${artifactId}`;
type ResultSource = { sessionId: string; item: SessionArtifactItem; receipt: PostArtifactResultResponse };
type Profile = "web" | "compose";

/** Confirm the server-projected origin by keyboard. The caller retains only the public result binding. */
export async function returnArtifactToOrigin(
  profile: Profile,
  page: Page,
  sessionId: string,
  item: SessionArtifactItem,
) {
  assertArtifactProof(profile);
  invariant(item.aiOrigin);
  const files = page.getByRole("region", { name: "Session files", exact: true });
  const send = files.getByRole("button", { name: "Return to original AI chat", exact: true });
  const confirmation = files.getByRole("group", { name: "Post a result", exact: true });
  const post = confirmation.getByRole("button", { name: "Confirm post", exact: true });
  const target = `${artifactPath(sessionId, item.artifactId)}/result`;
  await send.press("Enter");
  await expect(confirmation).toBeFocused();
  await expect(confirmation).toContainText(item.filename);
  await expect(confirmation).toContainText(`version ${item.version}`);
  invariant(
    (await confirmation.textContent())?.includes(`Original AI chat · ${item.aiOrigin.conversationId}`),
  );
  await expect(confirmation).toContainText("does not start an AI response");
  await page.keyboard.press("Escape");
  await expect(post).toHaveCount(0);
  await expect(send).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(confirmation).toBeFocused();
  await next(page, post);
  const [response] = await Promise.all([
    page.waitForResponse((r) => current(r, "POST", target)),
    page.keyboard.press("Enter"),
  ]);
  const body = PostArtifactResultRequest.parse(response.request().postDataJSON());
  invariant(body.destination.kind === "ai_origin" && body.expectedArtifactVersion === item.version);
  const receipt = PostArtifactResultResponse.parse(await read(response));
  await expect(confirmation).toHaveCount(0, cold);
  return { receipt, body };
}
async function selectedLink(page: Page, target: ResultSource, action: "preview" | "download") {
  const { sessionId, item, receipt } = target;
  const path = `${artifactPath(sessionId, item.artifactId)}/links`;
  const card = visibleCard(page, receipt.messageId);
  const [response] = await Promise.all([
    page.waitForResponse((r) => current(r, "POST", path)),
    card
      .getByRole("button", { name: action === "preview" ? "Preview" : "Download", exact: true })
      .press("Enter"),
  ]);
  const body = SessionArtifactLinkRequest.parse(response.request().postDataJSON());
  invariant(
    body.version === item.version &&
      body.action === action &&
      body.origin?.generation === receipt.generation &&
      body.origin.messageId === receipt.messageId,
  );
  const value = SessionArtifactLink.safeParse(await read(response));
  invariant(value.success && Date.parse(value.data.expiresAt) > Date.now());
  return value.data;
}
// Run in the page so that the reporter receives only a boolean.
export function checkCardPreview(el: Pick<Node, "textContent">, size: number) {
  const text = el.textContent ?? "";
  if (!Number.isSafeInteger(size) || size <= 0) return false;
  if (size <= 40) return text === `Short document (${size} bytes). Contents omitted.`;
  const bytes = new TextEncoder().encode(text).length;
  return text.endsWith("\n…") && bytes > 4 && bytes < size && bytes <= 4096;
}

export async function previewArtifactCard(profile: Profile, page: Page, target: ResultSource) {
  assertArtifactProof(profile);
  await selectedLink(page, target, "preview");
  const dialog = page.getByRole("dialog", { name: target.item.filename, exact: true });
  await expect(dialog).toBeVisible(cold);
  await expect(dialog).toContainText(`Plain text preview of version ${target.item.version}`);
  invariant(await dialog.locator("pre").evaluate(checkCardPreview, target.item.sizeBytes));
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(visibleCard(page, target.receipt.messageId)).toBeFocused();
}

/** Compare bytes against the host while the short-lived link remains private to the denial check. */
export async function downloadArtifactCard(
  profile: Profile,
  page: Page,
  target: ResultSource,
  sha256: string,
) {
  assertArtifactProof(profile);
  const { assertOriginal } = await import("./artifact-browser.ts");
  const [download, link] = await Promise.all([
    page.waitForEvent("download", cold),
    selectedLink(page, target, "download"),
  ]);
  try {
    invariant(download.suggestedFilename() === target.item.filename);
    await assertOriginal(await download.createReadStream(), { sha256, sizeBytes: target.item.sizeBytes });
    invariant((await download.failure()) === null);
  } finally {
    await download.delete();
  }
  return async (api: APIRequestContext) => {
    assertArtifactProof(profile);
    // A 404 must be caused by the current authorization decision, never by expiry.
    invariant(Date.parse(link.expiresAt) > Date.now());
    const origin = process.env.OCW_E2E_API_URL;
    invariant(origin);
    const result = await api.get(origin + link.url, { maxRedirects: 0, headers: { origin: web() } });
    try {
      invariant(
        result.status() === 404 && !result.headers().location && !result.headers()["content-disposition"],
      );
      const body = await result.body();
      try {
        invariant(body.length === 0 || ApiError.safeParse(JSON.parse(body.toString("utf8"))).success);
      } finally {
        body.fill(0);
      }
      invariant(Date.parse(link.expiresAt) > Date.now());
    } finally {
      await result.dispose();
    }
  };
}

async function listed(f: ArtifactProject, id: string, item: SessionArtifactItem, download: boolean) {
  const list = SessionArtifactList.parse(await read(await f.alex.api.get(`${bySession(id)}/artifacts`)));
  const current = list.items.find((i) => i.artifactId === item.artifactId);
  invariant(
    current?.version === item.version &&
      current.canDownload === download &&
      current.canShare &&
      current.shares?.length === 0,
  );
  return current;
}
async function denyResultSubstitutions(
  f: ArtifactProject,
  chat: Handoff,
  target: ResultSource,
  post: PostArtifactResultRequest,
) {
  const { api } = f.alex;
  const { item, receipt: origin, sessionId } = target;
  const artifact = artifactPath(sessionId, item.artifactId);
  const link = `${artifact}/links`;
  const data = SessionArtifactLinkRequest.parse({ version: item.version, action: "download", origin });
  const different = await read(await api.post(`${base}/ai-chats/drafts`, { data: {} }), 201);
  invariant(different && typeof different === "object" && "id" in different);
  const other = Id.parse(different.id);
  invariant(other !== chat.conversationId);
  const swap = {
    ...post,
    operationId: randomUUID(),
    destination: { kind: "ai_origin", conversationId: other },
  };
  expect((await api.post(`${artifact}/result`, { data: swap })).status()).toBe(400);
  expect((await api.post(`${artifactPath(randomUUID(), item.artifactId)}/links`, { data })).status()).toBe(
    404,
  );
  expect((await api.post(link, { data: { ...data, version: item.version + 1 } })).status()).toBe(404);
  expect(
    (await api.post(link, { data: { ...data, origin: { ...origin, generation: randomUUID() } } })).status(),
  ).toBe(404);
  invariant(item.aiOrigin);
  const moved = { messageId: item.aiOrigin.messageId, generation: item.aiOrigin.generation };
  expect((await api.post(link, { data: { ...data, origin: moved } })).status()).toBe(404);
  const blank = await snapshot(api, other);
  invariant(!blank.messages.some((row) => row.card?.workCard));
  for (const reader of [f.reviewer, f.owner]) {
    const fresh = await snapshot(reader.api, chat.conversationId);
    const notice = fresh.messages.find((row) => row.id === origin.messageId);
    invariant(notice?.body === "Work Zone update" && !notice.card);
    for (const action of ["preview", "download"]) {
      expect((await reader.api.post(link, { data: { ...data, action } })).status()).toBe(404);
    }
    expect((await reader.api.post(`${artifact}/result`, { data: post })).status()).toBe(404);
  }
}
async function noDownload(f: ArtifactProject, target: ResultSource, page: Page) {
  const { sessionId, item, receipt: origin } = target;
  const path = `${artifactPath(sessionId, item.artifactId)}/links`;
  const response = await f.alex.api.post(path, {
    data: { version: item.version, action: "download", origin },
  });
  expect(response.status()).toBe(404);
  const card = visibleCard(page, origin.messageId);
  await expect(card.getByRole("button", { name: "Preview", exact: true })).toBeVisible(cold);
  await expect(card.getByRole("button", { name: "Download", exact: true })).toHaveCount(0, cold);
  await listed(f, sessionId, item, false);
}

async function returnedFile(
  f: ArtifactProject,
  chat: Handoff,
  host: Host,
  checks: LaunchChecks,
  positive: boolean,
) {
  const { publishArtifact } = await import("./artifact-browser.ts");
  const { id, launch } = await approveHandoff(f, chat, host, checks, positive);
  const { api, page, context } = f.alex;
  const { conversationId } = chat;
  const view = await context.newPage();
  f.defer(() => view.close());
  const source = web() + pathFor(chat.source);
  await view.goto(source);
  await expect(visibleCard(view, launch.id).getByRole("button", { name: "Open session" })).toBeVisible(cold);
  const before = await snapshot(api, conversationId);
  const item = await publishArtifact({ ...f, sessionId: id }, { publisher: f.alex, recipient: f.alex });
  invariant(
    item.aiOrigin?.conversationId === conversationId &&
      item.aiOrigin.messageId === launch.id &&
      item.aiOrigin.generation === launch.card.workCard?.generation &&
      item.canDownload === positive,
  );
  const { receipt, body } = await returnArtifactToOrigin("web", page, id, item);
  const panel = page.getByRole("region", { name: "Session files", exact: true });
  await expect(panel.getByText("Result posted", { exact: true })).toBeVisible(cold);
  await expect(panel.getByRole("button", { name: "Return to original AI chat" })).toHaveCount(0);
  const target = { sessionId: id, item, receipt };
  const expected = {
    ...target,
    initiatorId: f.alex.userId,
    organizationId: f.organizationId,
    conversationId,
  };
  const card = visibleCard(view, receipt.messageId);
  await expect(card.getByRole("heading", { name: item.filename, exact: true })).toBeVisible(cold);
  await expect(card).toContainText(`Version ${item.version} · ${item.sizeBytes} bytes`);
  const artifact = artifactPath(id, item.artifactId);
  const repeated = PostArtifactResultResponse.parse(
    await read(await api.post(`${artifact}/result`, { data: body })),
  );
  invariant(repeated.messageId === receipt.messageId && repeated.generation === receipt.generation);
  const verify = async () => {
    const fresh = await snapshot(api, conversationId);
    invariant(fresh.messages.length === before.messages.length + 1);
    assertAiReturn(expected, fresh.messages);
  };
  await verify();
  await view.reload();
  await expect(card.getByRole("button", { name: "Preview", exact: true })).toBeVisible(cold);
  await verify();
  await previewArtifactCard("web", view, target);
  if (!positive) {
    await noDownload(f, target, view);
    await chat.allowDownload();
    await view.reload();
    await noDownload(f, target, view);
    checks.record("previewOnly");
    await noAnswers(f, conversationId);
    return;
  }
  checks.record("return");
  checks.record("detached");
  await denyResultSubstitutions(f, chat, target, body);
  const refuse = await downloadArtifactCard("web", view, target, f.sha256);
  checks.record("download");
  // Same user, independently signed-in API client and separate member.
  await refuse(f.alex.api);
  await refuse(f.reviewer.api);
  checks.record("swapped");
  invariant(chat.revoke);
  await chat.revoke();
  await refuse(context.request);
  await noDownload(f, target, view);
  // Self shares are deliberately hidden and immutable. Restore only the original exact right.
  await chat.allowDownload();
  await refuse(context.request);
  const refreshed = await listed(f, id, item, true);
  // The posted revision has no second destination action. Recheck the
  // actual launch binding on the viewer's current origin instead.
  invariant(refreshed.resultPosted === true && refreshed.aiOrigin === undefined);
  const live = await currentOrigin(api, launch.id);
  invariant(live.origin.generation === item.aiOrigin.generation && live.card.workCard?.sessionId === id);
  await view.reload();
  const denySource = await downloadArtifactCard("web", view, target, f.sha256);
  checks.record("downloadRuleLost");
  const rules = `${base}/permission-rules`;
  const data = { subjectKind: "user", subjectId: f.alex.userId, permission: "channel.read", effect: "deny" };
  const rule = PermissionRule.parse(await read(await f.admin.post(rules, { data })));
  try {
    invariant(
      rule.effect === "deny" && rule.permission === "channel.read" && rule.subjectId === f.alex.userId,
    );
    await denySource(context.request);
    const denied = await api.post(`${artifact}/links`, {
      data: { version: item.version, origin: receipt, action: "download" },
    });
    expect(denied.status()).toBe(404);
    expect((await api.post(`${artifact}/result`, { data: body })).status()).toBe(404);
    expect((await api.get(originOf(launch.id))).status()).toBe(404);
    const hidden = await listed(f, id, item, true);
    invariant(hidden.resultPosted === true && hidden.aiOrigin === undefined);
    await expect(card.getByRole("button", { name: /^(?:Download|Preview)$/u })).toHaveCount(0, cold);
    await expect(card.getByText(item.filename, { exact: true })).toHaveCount(0, cold);
    await view.reload();
    await expect(view.getByText(item.filename, { exact: true })).toHaveCount(0, cold);
  } finally {
    await read(await f.admin.delete(`${rules}/${rule.id}`));
  }
  checks.record("sourceLost");
  await verify();
  await noAnswers(f, conversationId);
  invariant(host.starts.length === 1 && host.prompts.length === 1);
  checks.record("generationsZero");
}

export async function exerciseAiHandoff(browser: Browser, project: Viewport, checks: LaunchChecks) {
  return withLaunchProof("web", async () => {
    const { withArtifactProject } = await import("./artifact-browser.ts");
    for (const scenario of ["stale", "preview", "download"] as const) {
      const host = observedHost();
      await withArtifactProject(
        browser,
        project === "mobile" ? 390 : 1440,
        async (f) => {
          const chat = await aiSource(f, scenario === "download");
          if (scenario === "stale") {
            const cases = [
              "rejected",
              "withdrawn",
              "expired",
              "hostReplaced",
              "sourceEdited",
              "membershipRemoved",
              "actorDisabled",
            ] as const;
            for (const cause of cases) await staleHandoff(f, chat, host, cause, checks);
          } else await returnedFile(f, chat, host, checks, scenario === "download");
        },
        { runtime: host.runtime, manageStorage: scenario !== "stale" },
      ).finally(host.release);
    }
  });
}
