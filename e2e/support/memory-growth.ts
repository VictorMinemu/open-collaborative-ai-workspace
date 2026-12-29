import { type APIRequestContext, type APIResponse, expect, type Page } from "@playwright/test";
import {
  GrowthRunDetail,
  GrowthSettingsUpdate,
  MemoryGrowthSettings,
} from "../../packages/contracts/src/memory-growth";
import { ADMIN } from "../tests/env";
import { type Actor, apiAs, ensureMember } from "./actors";
import { startCell } from "./agent-section";
import { FAKE_URL, freshPersonalBot } from "./bot-tools";
import type { FakeCellOptions } from "./fake-cell-plugin";
import { memoryScopes } from "./memory";

type Role = "owner" | "reviewer" | "outsider";
export function growthActor(scene: string, role: Role): Actor {
  const name = { owner: "Jordan Lee", reviewer: "Morgan Chen", outsider: "Taylor Reed" }[role];
  return {
    name,
    email: `review-${scene}-${role}@ocw.test`,
    password: ["fictional", scene, role, "0729"].join("-"),
  };
}

export function growthBarrier() {
  const entered = Promise.withResolvers<void>();
  const leave = Promise.withResolvers<void>();
  return {
    ready: entered.promise,
    release: leave.resolve,
    park: () => {
      entered.resolve();
      return leave.promise;
    },
  };
}
export async function withGrowthBarrier<T>(gate: ReturnType<typeof growthBarrier>, work: () => Promise<T>) {
  try {
    await gate.ready;
    return await work();
  } finally {
    gate.release();
  }
}

export function localGrowthFake(base = FAKE_URL) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/u.exec(base)?.[1];
  if (!port || Number(port) < 1024 || Number(port) > 65535)
    throw Error("A loopback fake on the isolated stack is required.");
  return base;
}
export async function received(pending: Promise<APIResponse>, operation: string) {
  const res = await pending;
  expect(res.ok(), `${operation} (${res.status()})`).toBe(true);
  return res;
}

export const reviewRoot = (id: string) => `/api/v1/me/agents/${encodeURIComponent(id)}/memory-review`;

export async function growthSession(
  scene: string,
  opts: Pick<FakeCellOptions, "afterMemoryResult" | "echoMemorySearch" | "toolCallsFor" | "replyText"> = {},
) {
  localGrowthFake();
  const accounts = {
    owner: growthActor(scene, "owner"),
    reviewer: growthActor(scene, "reviewer"),
    outsider: growthActor(scene, "outsider"),
  };
  const admin = await apiAs(ADMIN);
  const apis = [admin];
  let activeCell: Awaited<ReturnType<typeof startCell>> | undefined;
  const close = async () => {
    try {
      await activeCell?.stop();
    } finally {
      await Promise.all(apis.map((api) => api.dispose()));
    }
  };
  try {
    const ids = { owner: "", reviewer: "", outsider: "" };
    const contexts = {} as Record<Role, APIRequestContext>;
    for (const role of ["owner", "reviewer", "outsider"] as const) {
      ids[role] = await ensureMember(
        admin,
        accounts[role],
        role === "owner" ? "developer" : role === "reviewer" ? "lead" : "standard",
      );
      contexts[role] = await apiAs(accounts[role]);
      apis.push(contexts[role]);
    }
    const { owner, reviewer, outsider } = contexts;
    const cell = await startCell({ replyText: () => "I’ve noted your message.", ...opts });
    activeCell = cell;
    // freshPersonalBot already ended Nova's interview through the e2e seed (35 D-16: the owner cannot skip it).
    const nova = await freshPersonalBot(accounts.owner, ids.owner);
    await received(owner.patch(`/api/v1/agents/${nova.id}`, { data: { name: "Nova" } }), "Name the agent");
    await expect
      .poll(
        async () => {
          const { agents } = (await (await received(owner.get("/api/v1/agents"), "List agents")).json()) as {
            agents: { id: string; status: string }[];
          };
          return agents.find((a) => a.id === nova.id)?.status;
        },
        { timeout: 30000 },
      )
      .toBe("ready");
    const root = reviewRoot(nova.id);
    const settings = async () =>
      MemoryGrowthSettings.parse(
        await (await received(owner.get(root), "Read memory review settings")).json(),
      );
    const enroll = async (patch: Partial<GrowthSettingsUpdate> = {}) => {
      const current = await settings();
      const model = current.models.find((m) => m.backend === "mock");
      expect(model, "An explicit fake model is available").toBeTruthy();
      const data = GrowthSettingsUpdate.parse({
        enabled: true,
        expectedVersion: current.revision,
        timeZone: "UTC",
        memory: true,
        style: false,
        patterns: false,
        skills: false,
        completions: false,
        sharedScopeId: null,
        ...patch,
        allowMetered: false,
        model,
      });
      return MemoryGrowthSettings.parse(
        await (await received(owner.patch(root, { data }), "Save explicit consent")).json(),
      );
    };
    const tick = async () => {
      const p = await settings();
      const res = await received(
        owner.post("/api/v1/test/memory-growth/advance", {
          data: { agentId: nova.id, expectedVersion: p.revision },
        }),
        "Advance one enrolled review window",
      );
      return ((await res.json()) as { runId: string }).runId;
    };
    const detail = async (id: string) =>
      GrowthRunDetail.parse(
        await (await received(owner.get(`${root}/runs/${id}`), "Read review outcome")).json(),
      );
    const finished = async (id: string) => {
      await expect
        .poll(async () => (await detail(id)).state, { timeout: 90000, intervals: [200, 500, 1000] })
        .not.toMatch(/^(queued|running)$/u);
      return detail(id);
    };
    return {
      admin,
      ids,
      accounts,
      owner,
      reviewer,
      outsider,
      nova,
      cell,
      root,
      settings,
      enroll,
      tick,
      detail,
      finished,
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
export type GrowthSession = Awaited<ReturnType<typeof growthSession>>;

/** A real team whose only readers are the author and the reviewer. */
export async function growthTeam(session: GrowthSession, name = "Product planning") {
  const { admin, ids } = session;
  const create = async (kind: "department" | "team", title: string, parentId: string | null) => {
    const { units } = (await (await received(admin.get("/api/v1/units"), "Read teams")).json()) as {
      units: { id: string; name: string; parentId: string | null }[];
    };
    const existing = units.find((item) => item.parentId === parentId && item.name === title);
    if (existing) return existing.id;
    const res = await received(
      admin.post("/api/v1/units", { data: { kind, name: title, parentId } }),
      "Create team",
    );
    return ((await res.json()) as { id: string }).id;
  };
  const department = await create("department", "Operations", null);
  const unitId = await create("team", name, department);
  for (const [userId, role] of [
    [ids.owner, "member"],
    [ids.reviewer, "lead"],
  ] as const) {
    const res = await admin.post(`/api/v1/units/${unitId}/members`, { data: { userId, role } });
    expect(res.ok() || res.status() === 409, "Enroll the team member").toBe(true);
  }
  const scopeId = (await memoryScopes(admin)).find(
    (scope) => scope.kind === "unit" && scope.unitId === unitId,
  )?.id;
  if (!scopeId) throw Error("Missing memory scope for the team");
  return { unitId, scopeId };
}

/** Authentic browser input is part of eligibility. Paste and restored drafts are tested separately. */
export async function sendTyped(page: Page, conversationId: string, text: string) {
  const editor = page.getByTestId("composer");
  await editor.click();
  await editor.pressSequentially(text);
  const sent = page.waitForResponse(
    (resp) =>
      new URL(resp.url()).pathname === `/api/v1/conversations/${conversationId}/messages` &&
      resp.request().method() === "POST",
  );
  await editor.press("Enter");
  const response = await sent;
  expect(response.ok(), "The message was actually sent").toBe(true);
  const json = (await response.json()) as { id: string };
  return json.id;
}
