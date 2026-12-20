import { randomUUID } from "node:crypto";
import { type Browser, type BrowserContext, expect, type Page } from "@playwright/test";
import { ApprovalDetail, ApprovalSummary } from "../../packages/contracts/src/approvals";
import { BoardCard } from "../../packages/contracts/src/board";
import { Id } from "../../packages/contracts/src/common";
import { MeResponse } from "../../packages/contracts/src/identity";
import {
  MiniAppDetails,
  MiniAppDraft,
  type MiniAppImpactRequest,
  MiniAppReview,
} from "../../packages/contracts/src/mini-app-review";
import type { MiniAppManifest } from "../../packages/contracts/src/mini-app-schema";
import {
  MiniAppAccessView,
  type MiniAppRights,
  type MiniAppTarget,
} from "../../packages/contracts/src/mini-app-sharing";
import { ADMIN, API_URL } from "../tests/env";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "./actors";
import { seedChatAttachment } from "./agent-files";
import { addAgent, send, startCell } from "./agent-section";
import type { FakeCellPlugin, MentionPayload } from "./fake-cell-plugin";
import { miniAppAgent } from "./mini-app-agent";
import {
  distinctInspectionContexts,
  inspectionRows,
  inspectionSource,
  inspectionTemplate,
} from "./mini-app-scenarios";

export type Theme = "light" | "dark";
export type MemberSession = {
  context: BrowserContext;
  page: Page;
  userId: string;
  sessionId: string;
  organizationId: string;
  name: string;
  email: string;
};
export type AppSource = { manifest: MiniAppManifest; source: string };
export const apps = "/api/v1/mini-apps";
export const appPath = (id: string) => apps + "/" + Id.parse(id);
export function requestAs(who: MemberSession, method: string, path: string, data?: object) {
  if (!path.startsWith("/api/v1/")) throw new Error("Expected a workspace endpoint.");
  return who.context.request.fetch(API_URL + path, {
    method,
    headers: { origin: BASE_URL },
    maxRedirects: 0,
    ...(data ? { data } : {}),
  });
}
export async function apiBody(
  who: MemberSession,
  method: string,
  path: string,
  data?: object,
): Promise<unknown> {
  const response = await requestAs(who, method, path, data);
  if (!response.ok()) {
    const error = await response.json().catch(() => null);
    const code = error?.error?.code;
    throw new Error(
      method +
        " " +
        path.split("/").slice(0, 4).join("/") +
        " returned " +
        response.status() +
        (typeof code === "string" && /^[a-z_]{1,50}$/.test(code) ? " " + code : ""),
    );
  }
  return response.json();
}
export const idOf = (record: unknown) => Id.parse((record as { id?: unknown })?.id);
const fieldPerson = (name: string, tag: string): Actor => ({
  name,
  email: "visits-" + name.split(" ")[0]?.toLowerCase() + "-" + tag + "@ocw.test",
  password: "E2e-only-" + randomUUID(),
});

async function createAgent(owner: Actor) {
  const api = await apiAs(owner);
  try {
    const bot = await addAgent(api, "Iris", "rose");
    const skipped = await api.post("/api/v1/agents/" + bot.id + "/onboarding", { data: { action: "skip" } });
    expect(skipped.ok()).toBe(true);
    expect((await skipped.json()).status).toBe("skipped");
    return bot;
  } finally {
    await api.dispose();
  }
}

export async function startAppWorkspace(
  browser: Browser,
  project: string,
  theme: Theme = "light",
  desktopOwner?: Actor,
) {
  const tag = randomUUID().slice(-8);
  const people = {
    owner: desktopOwner ?? fieldPerson("Sky Morgan", tag),
    reader: fieldPerson("Ren Park", tag),
    reviewer: fieldPerson("Tess Lane", tag),
  };
  const contexts = new Set<BrowserContext>();
  const cells = new Set<FakeCellPlugin>();
  async function close() {
    try {
      for (const cell of cells) await cell.stop();
    } finally {
      for (const context of contexts) await context.close();
    }
  }
  async function member(
    profile: Pick<Actor, "email" | "password">,
    role: "admin" | "standard",
    interactive: boolean,
  ) {
    const signed = interactive
      ? await openAs(browser, profile, project)
      : await auxiliary(browser, profile, project);
    const { context, page } = signed;
    contexts.add(context);
    await page.emulateMedia({ colorScheme: theme });
    const me = await context.request.get(API_URL + "/api/v1/me", { headers: { origin: BASE_URL } });
    expect(me.ok()).toBe(true);
    const data = MeResponse.parse(await me.json());
    expect(data.organization.role).toBe(role);
    return {
      ...signed,
      userId: data.user.id,
      sessionId: data.sessionId,
      organizationId: data.organization.id,
      name: data.user.name,
      email: profile.email,
    };
  }
  try {
    const setup = await apiAs(ADMIN);
    try {
      for (const p of [people.owner, people.reader]) await ensureMember(setup, p, "standard");
      await ensureMember(setup, people.reviewer, "admin");
    } finally {
      await setup.dispose();
    }
    const admin = await member(ADMIN, "admin", true);
    const owner = await member(people.owner, "standard", true);
    const reader = await member(people.reader, "standard", false);
    const reviewer = await member(people.reviewer, "admin", false);
    const visitor = await browser.newContext({ viewport: viewport(project) });
    contexts.add(visitor);
    expect(await visitor.cookies()).toHaveLength(0);
    const participants = [admin, owner, reader, reviewer];
    distinctInspectionContexts(participants, visitor);
    expect(new Set(participants.map((p) => p.organizationId)).size).toBe(1);
    async function agent() {
      const bot = await createAgent(people.owner);
      const cell = await startCell({ autoReply: false, autoDone: false });
      cells.add(cell);
      await cell.ackAll();
      await owner.page.goto(BASE_URL + "/agent/" + bot.id + "/c/" + bot.dmId);
      await expect(owner.page.getByTestId("composer")).toBeVisible({ timeout: 20_000 });
      async function ask(text: string) {
        const from = cell.events.length;
        await send(owner.page, text);
        function delivered() {
          return cell.events
            .slice(from)
            .filter((e) => e.type === "agent.mention.v1")
            .map((e) => e.data as unknown as MentionPayload)
            .find((m) => m.agent.id === bot.id && m.message.text.includes(text));
        }
        await expect.poll(() => !!delivered(), { timeout: 20_000 }).toBe(true);
        const turn = delivered()!;
        return { turn, tools: miniAppAgent(cell, turn), done: () => cell.turnDone(turn, "replied") };
      }
      async function attachChart(bytes: Buffer) {
        const api = await apiAs(people.owner);
        try {
          return await seedChatAttachment(api, bot.dmId, {
            name: "chart.html",
            bytes,
            contentType: "text/html",
          });
        } finally {
          await api.dispose();
        }
      }
      return { cell, bot, ask, attachChart };
    }
    return { admin, owner, reader, reviewer, visitor, close, tag, agent, theme, project };
  } catch (error) {
    await close();
    throw error;
  }
}

function viewport(project: string) {
  return project === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 };
}
// The remaining two independent sessions use the real auth API. Load the UI
// only when a journey needs it, keeping each browser's footprint bounded.
async function auxiliary(browser: Browser, profile: Pick<Actor, "email" | "password">, project: string) {
  const context = await browser.newContext({
    viewport: viewport(project),
    ...(project === "mobile" ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  try {
    const signin = await context.request.post(API_URL + "/api/auth/sign-in/email", {
      headers: { origin: BASE_URL },
      data: { email: profile.email, password: profile.password },
    });
    expect(signin.ok()).toBe(true);
    return { context, page: await context.newPage() };
  } catch (error) {
    await context.close();
    throw error;
  }
}
export type AppWorkspace = Awaited<ReturnType<typeof startAppWorkspace>>;

export async function startInspectionExample(
  browser: Browser,
  project: string,
  theme: Theme = "light",
  desktopOwner?: Actor,
) {
  const workspace = await startAppWorkspace(browser, project, theme, desktopOwner);
  const { admin, owner, reader, tag } = workspace;
  try {
    const parentId = idOf(
      await apiBody(admin, "POST", "/api/v1/units", {
        kind: "department",
        name: "Visits " + tag,
        parentId: null,
      }),
    );
    const unitId = idOf(
      await apiBody(admin, "POST", "/api/v1/units", { kind: "team", name: "Inspectors " + tag, parentId }),
    );
    for (const user of [owner, reader])
      await apiBody(admin, "POST", "/api/v1/units/" + unitId + "/members", {
        userId: user.userId,
        role: "member",
      });
    const templateId = idOf(
      await apiBody(admin, "POST", "/api/v1/record-templates", {
        ...inspectionTemplate,
        name: "Visit planning " + tag,
        unitId,
      }),
    );
    const channelId = idOf(
      await apiBody(admin, "POST", "/api/v1/channels", {
        name: "inspections-" + tag,
        unitId,
        templateId,
        visibility: "private",
        layout: "board",
      }),
    );
    const members = "/api/v1/channels/" + channelId + "/members";
    for (const user of [owner, reader])
      await apiBody(admin, "POST", members, { kind: "user", id: user.userId });
    const cards = "/api/v1/boards/" + channelId + "/cards";
    const marker = "Restricted-" + tag;
    const ids: string[] = [];
    for (const fields of inspectionRows(marker)) {
      const card = BoardCard.parse(
        await apiBody(owner, "POST", cards, {
          fields,
          description: "Private schedule " + tag,
          clientMessageId: randomUUID(),
        }),
      );
      ids.push(card.messageId);
      // The source exists and the owner sees it on the owning route. Absence
      // downstream is meaningful only after this positive check.
      const actual = BoardCard.parse(await apiBody(owner, "GET", cards + "/" + card.messageId));
      expect(actual.fields.private_note === marker).toBe(true);
    }
    return {
      ...workspace,
      unitId,
      templateId,
      channelId,
      ids,
      members,
      cards,
      marker,
      source: inspectionSource(channelId, templateId),
    };
  } catch (error) {
    await workspace.close();
    throw error;
  }
}
export type Inspection = Awaited<ReturnType<typeof startInspectionExample>>;

export async function requestRelease(
  owner: MemberSession,
  source: AppSource,
  base?: MiniAppDetails["summary"]["scope"],
) {
  const draft = MiniAppDraft.parse(
    await apiBody(owner, "POST", apps + "/drafts", {
      ...source,
      requestId: randomUUID(),
      ...(base ? { base } : {}),
    }),
  );
  return requestReview(owner, draft.appId, { kind: "release", versionId: draft.versionId, transforms: [] });
}
export async function requestReview(who: MemberSession, appId: string, request: MiniAppImpactRequest) {
  const review = MiniAppReview.parse(await apiBody(who, "POST", appPath(appId) + "/impact", request));
  return MiniAppReview.parse(
    await apiBody(who, "POST", appPath(appId) + "/reviews", { previewId: review.previewId }),
  );
}
export async function approveRelease(admin: MemberSession, review: MiniAppReview) {
  const read = MiniAppReview.parse(
    await apiBody(admin, "GET", appPath(review.appId) + "/reviews/" + review.previewId),
  );
  expect(read.digest).toBe(review.digest);
  expect(read.canDecide).toBe(true);
  const path = "/api/v1/approvals/" + Id.parse(review.approvalId);
  const approval = ApprovalDetail.parse(await apiBody(admin, "GET", path));
  const result = ApprovalSummary.parse(
    await apiBody(admin, "POST", path + "/decision", {
      actionHash: approval.actionHash,
      outcome: "approved",
    }),
  );
  expect(result.status).toBe("applied");
  return appDetails(admin, review.appId);
}
export const appDetails = async (who: MemberSession, id: string) =>
  MiniAppDetails.parse(await apiBody(who, "GET", appPath(id)));
export async function changeAccess(
  admin: MemberSession,
  id: string,
  target: MiniAppTarget,
  rights: MiniAppRights[] | null,
) {
  const { summary } = await appDetails(admin, id);
  const body = {
    scope: summary.scope,
    audienceRevision: summary.audienceRevision,
    action: rights
      ? { kind: "grant", grant: { target, open: true, collections: rights } }
      : { kind: "revoke", target },
  };
  const path = appPath(id) + "/access";
  const preview = MiniAppAccessView.parse(await apiBody(admin, "POST", path + "/preview", body));
  const result = MiniAppAccessView.parse(
    await apiBody(admin, "POST", path, { ...body, preview: preview.preview }),
  );
  expect(result.audienceRevision).toBe(preview.audienceRevision + 1);
  return result;
}
export async function publishFor(
  w: AppWorkspace,
  source: AppSource,
  who: MemberSession[] = [w.owner, w.reader],
) {
  const review = await requestRelease(w.owner, source);
  const details = await approveRelease(w.admin, review);
  const rights = details.collections.map((c) => ({
    id: c.id,
    read: true,
    write: c.writable,
    export: c.exportable,
    recipient: c.recipient,
  }));
  for (const member of who)
    await changeAccess(w.admin, review.appId, { kind: "person", id: member.userId }, rights);
  return appDetails(w.owner, review.appId);
}
