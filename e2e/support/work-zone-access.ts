import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type APIRequestContext, type Browser, expect, type Page, type Route } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { MeResponse } from "../../packages/contracts/src/identity";
import { WORK_SESSION_GRAINS as G, type WorkSessionTemplate } from "../../packages/contracts/src/permissions";
import { EventTypes, ServerFrame, WorkSessionAccessChanged } from "../../packages/contracts/src/realtime";
import {
  WorkSession,
  WorkSessionChanges,
  WorkSessionDetail,
  WorkSessionDiff,
  WorkSessionFollow,
  WorkSessionList,
  WorkSessionParticipant,
} from "../../packages/contracts/src/work-session";
import { ADMIN } from "../tests/env";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, userIdOf } from "./actors";
import { asSuperuser } from "./superuser";
import { startFakeDevice } from "./work-zone-device";
import {
  authorizeProjectLaunch,
  createTeamProject,
  linkRepo,
  removeTeamProject,
  setAudience,
  shareDevice,
} from "./work-zone-projects";

export const privateFile = "review-only.md";
export const marker = "Synthetic patch line";
export const privateText = [privateFile, marker, "Scratch repository for an end-to-end test."];
const timeout = 30_000;
const sessions = "/api/v1/work-sessions";
const rules = "/api/v1/permission-rules";
const check = (condition: boolean, label: string) => expect(Number(condition), label).toBe(1);

export function watchSession(page: Page, id: string, userId: string) {
  const seen = {
    changed: 0,
    subscriptions: 0,
    deliveries: 0,
    revoked: 0,
    get leaked() {
      return this.privateTextSeen + this.privateSession + this.malformedSummary + this.unexpectedFiles;
    },
    malformedSummary: 0,
    unexpectedFiles: 0,
    privateTextSeen: 0,
    privateSession: 0,
    diffReads: 0,
    summaries: 0,
    allowSummary: false,
    approvedWrites: 0,
  };
  page.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === `${sessions}/${id}/diff`)
      seen.diffReads++;
  });
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string" || !payload.startsWith("{")) return;
      const frame = ServerFrame.safeParse(JSON.parse(payload)).data;
      if (!frame || !("topic" in frame)) return;
      if (
        frame.topic === `user:${userId}` &&
        frame.op === "eph" &&
        frame.type === EventTypes.workSessionAccessChanged &&
        WorkSessionAccessChanged.safeParse(frame.data).data?.sessionId === id
      )
        seen.changed++;
      if (frame.topic !== `ws:${id}` && frame.topic !== `user:${userId}`) return;
      // A successful GET may send its file summary to the asking viewer alone.
      // Never allow patch bytes or tool output, even on an authorized private topic.
      if (
        frame.op === "eph" &&
        frame.type === EventTypes.workSessionChanges &&
        frame.topic === `user:${userId}`
      ) {
        const summary = WorkSessionChanges.safeParse(frame.data).data;
        if (
          !seen.allowSummary ||
          !summary ||
          typeof frame.data !== "object" ||
          !frame.data ||
          !("sessionId" in frame.data) ||
          frame.data.sessionId !== id ||
          "patch" in frame.data ||
          privateText.some((text) => text !== privateFile && payload.includes(text))
        )
          seen.malformedSummary++;
        else {
          // The authorized peer can see earlier summaries in flight. Each
          // contains the original file and a prefix of the approved writes.
          const paths = summary.files.map((entry) => entry.path);
          const expected = [
            privateFile,
            ...Array.from({ length: paths.length - 1 }, (_, i) => `notes/ocw-change-${i + 1}.md`),
          ];
          if (
            paths.length !== expected.length ||
            paths.length > seen.approvedWrites + 1 ||
            !expected.every((name) => paths.includes(name)) ||
            summary.files.some((entry) => entry.status !== "untracked")
          )
            seen.unexpectedFiles++;
          else seen.summaries++;
        }
        return;
      }
      if (privateText.some((text) => payload.includes(text))) seen.privateTextSeen++;
      if (frame.topic !== `ws:${id}`) return;
      if (frame.op === "ev" && frame.type === EventTypes.workSessionUpdated) {
        const session = WorkSession.safeParse(frame.data).data;
        if (
          !session ||
          session.branch !== null ||
          session.diffStat !== null ||
          session.viewerCan !== undefined
        )
          seen.privateSession++;
      }
      if (frame.op === "subscribed") seen.subscriptions++;
      if (frame.op === "revoked") seen.revoked++;
      if (frame.op === "ev" || frame.op === "eph") seen.deliveries++;
    });
  });
  return seen;
}

// Hold real upstream bytes after the server has decided. A rights change can cancel a
// browser request and start another. Keep every matching response behind the same gate.
export async function heldRead(page: Page, url: string, accepts: (body: unknown) => boolean) {
  const gate = Promise.withResolvers<void>();
  let held = 0;
  let delivered = 0;
  let cancelled = 0;
  let closed = false;
  const active = new Set<Promise<void>>();
  const read = async (route: Route) => {
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
    try {
      const accepted = response.status() === 200 && accepts(await response.json());
      if (accepted) held++;
      await gate.promise;
      try {
        await route.fulfill({ response });
        if (accepted) delivered++;
      } catch (error) {
        // A superseded read can be aborted by the app before its held bytes
        // reach the browser. Every other failure still fails this test.
        if (route.request().failure()?.errorText !== "net::ERR_ABORTED") throw error;
        if (accepted) cancelled++;
      }
    } finally {
      await response.dispose();
    }
  };
  const handler = async (route: Route) => {
    if (route.request().method() !== "GET") return route.continue();
    const pending = read(route);
    active.add(pending);
    try {
      await pending;
    } finally {
      active.delete(pending);
    }
  };
  await page.route(url, handler);
  return {
    ready: () =>
      expect.poll(() => held, { timeout, message: "server authorized the held response" }).toBeGreaterThan(0),
    async release() {
      if (!closed) {
        closed = true;
        // Removing the last route disables interception. Finish the paused
        // responses before uninstalling the handler, then drain any arrivals.
        gate.resolve();
        await Promise.all(active);
        await page.unroute(url, handler);
        await Promise.all(active);
      }
      return { held, delivered, cancelled };
    },
  };
}

type Cleanup = (step: () => Promise<unknown>) => void;
type Person = { actor: Actor; userId: string; api: APIRequestContext };

async function person(
  admin: APIRequestContext,
  name: string,
  cleanup: Cleanup,
  other = false,
): Promise<Person> {
  const tag = randomUUID();
  const actor = { name, email: `access-${tag}@ocw.test`, password: randomUUID() };
  const userId = await ensureMember(admin, actor, "developer");
  // A disposable instance accepts setup only once. As in headless-pairing, move just
  // this newly invited identity before login. All session decisions use its real API.
  if (other) {
    await asSuperuser("insert into auth.organization (id,name,slug) values ($1,'Elsewhere',$2)", [
      tag,
      `access-${tag}`,
    ]);
    cleanup(async () => {
      await asSuperuser("delete from auth.session where user_id=$1", [userId]);
      const deleted = await asSuperuser("delete from auth.organization where id=$1 and slug=$2", [
        tag,
        `access-${tag}`,
      ]);
      expect(deleted.rowCount, "release the synthetic organization").toBe(1);
    });
    await asSuperuser("delete from auth.member where user_id=$1", [userId]);
    await asSuperuser("delete from app.org_members where user_id=$1", [userId]);
    await asSuperuser("insert into auth.member (organization_id,user_id,role) values ($1,$2,'owner')", [
      tag,
      userId,
    ]);
    await asSuperuser(
      "insert into app.org_members (organization_id,user_id,display_name,role) values ($1,$2,$3,'admin')",
      [tag, userId, name],
    );
    await asSuperuser("delete from auth.session where user_id=$1", [userId]);
  } else {
    cleanup(async () =>
      expect((await admin.post(`/api/v1/members/${userId}/deactivate`)).status()).toBe(200),
    );
  }
  const api = await apiAs(actor);
  cleanup(() => api.dispose());
  if (other) {
    const me = MeResponse.parse(await (await api.get("/api/v1/me")).json());
    check(me.organization.id === tag && me.user.id === userId, "other organization signed in");
  }
  return { actor, userId, api };
}

async function prepare(browser: Browser, project: string, cleanup: Cleanup, coordinated: boolean) {
  const tag = `${project}-${randomUUID().slice(0, 8)}`;
  const admin = await apiAs(ADMIN);
  cleanup(() => admin.dispose());
  const host = await userIdOf(admin);
  const owner = await person(admin, "Session Owner", cleanup);
  const reader = await person(admin, "Reviewing Participant", cleanup);
  const peer = await person(admin, "Authorized Peer", cleanup);
  const observer = await person(admin, "Read Only", cleanup);
  const departed = await person(admin, "Former Creator", cleanup);
  const follower = await person(admin, "Following Member", cleanup);
  const approver = await person(admin, "Session Approver", cleanup);
  const foreign = await person(admin, "Other Administrator", cleanup, true);
  const members = [owner, reader, peer, observer, departed, follower, approver].map(({ userId }) => ({
    userId,
  }));
  expect(new Set([host, foreign.userId, ...members.map((m) => m.userId)]).size).toBe(9);

  const root = mkdtempSync(join(tmpdir(), "wza-"));
  cleanup(async () => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "tmp"));
  const extra = `departed-${tag}`;
  const barrier = join(root, "release");
  const mode = coordinated ? "default" : "plan";
  const device = await startFakeDevice(admin, {
    ...(coordinated
      ? { env: { OCW_RUNTIME_FAKE_HOLD_FILE: barrier, OCW_RUNTIME_FAKE_STEER_AT_STEP: "1" } }
      : {}),
    fixtureRoot: root,
    name: `Access ${tag}`,
    projectName: `access-${tag}`,
    extraProjects: [extra],
  });
  cleanup(() => device.stop({ requireRevoke: true }));
  const team = await createTeamProject(admin, { name: `Access ${tag}`, members });
  cleanup(() => removeTeamProject(admin, team));
  const second = Id.parse(device.extraProjectIds[extra]);
  for (const projectId of [device.projectId, second]) {
    await linkRepo(admin, team.unitId, projectId);
    const grant = await authorizeProjectLaunch(
      admin,
      { deviceId: device.deviceId, projectId },
      "claude-code",
      mode,
    );
    cleanup(async () => {
      const result = await admin.delete(`/api/v1/devices/${device.deviceId}/work-host-grants/${grant.id}`, {
        data: { keyGeneration: grant.keyGeneration, expectedRevision: grant.revision },
      });
      expect(result.status(), "retire host consent").toBe(200);
    });
  }
  const share = async ({ userId }: Person) => {
    await shareDevice(admin, device.deviceId, userId, mode);
    cleanup(async () =>
      expect((await admin.delete(`/api/v1/devices/${device.deviceId}/grants/user/${userId}`)).status()).toBe(
        200,
      ),
    );
  };
  await share(owner);
  await share(departed);
  const rule = async (
    subjectId: string,
    permission: (typeof G)[keyof typeof G],
    effect: "allow" | "deny",
  ) => {
    const response = await admin.post(rules, {
      data: { subjectKind: "user", subjectId, permission, effect, scopeUnitId: team.unitId },
    });
    expect(response.status(), "save project rule").toBe(200);
    const id = Id.parse((await response.json()).id);
    let active = true;
    const revoke = async () => {
      if (!active) return;
      expect((await admin.delete(`${rules}/${id}`)).status(), "remove project rule").toBe(200);
      active = false;
    };
    cleanup(revoke);
    return revoke;
  };
  await rule(host, G.FULL_CONTROL, "allow");
  if (coordinated) {
    for (const permission of [G.QUEUE, G.STEER, G.FILES_VIEW]) {
      await rule(owner.userId, permission, "allow");
      await rule(reader.userId, permission, "allow");
    }
    for (const permission of [G.REORDER_QUEUE, G.APPROVE, G.FILES_SHARE, G.TERMINAL_VIEW])
      await rule(owner.userId, permission, "allow");
  }
  await rule(owner.userId, G.DIFF_VIEW, "deny");
  await rule(approver.userId, G.APPROVE, "allow");
  await rule(peer.userId, G.DIFF_VIEW, "allow");
  const withdraw = await rule(reader.userId, G.DIFF_VIEW, "allow");

  const start = async (creator: Person, projectId: string, title: string) => {
    const response = await creator.api.post(sessions, {
      data: {
        title,
        runtime: "claude-code",
        projectId,
        permissionMode: mode,
        visibility: { kind: "project" },
      },
    });
    expect(response.status(), "create session").toBe(200);
    const session = WorkSession.parse(await response.json());
    const path = `${sessions}/${session.id}`;
    cleanup(async () => expect((await admin.post(`${path}/archive`, { data: {} })).status()).toBe(200));
    check(
      session.createdBy === creator.userId && session.deviceId === device.deviceId,
      "separate creator and device owner",
    );
    await expect
      .poll(async () => Number((await detail(admin, path)).session.status === "idle"), { timeout })
      .toBe(1);
    return session.id;
  };
  const title = `Review ${tag}`;
  const id = await start(owner, device.projectId, title);
  const path = `${sessions}/${id}`;
  // A regular tracked README is read by the fake. A separate untracked file
  // makes the patch marker independent of the allowed assistant Markdown.
  const repos = join(root, "tmp");
  const dirs = readdirSync(repos).filter((name) => name.startsWith("ocw-e2e-repo-"));
  expect(dirs.length).toBe(1);
  writeFileSync(join(repos, dirs[0]!, device.projectName, privateFile), `${marker}\n`, {
    flag: "wx",
    mode: 0o600,
  });

  const departedPath = `${sessions}/${await start(departed, second, `Previous ${tag}`)}`;
  expect((await admin.delete(`/api/v1/units/${team.unitId}/members/${departed.userId}`)).status()).toBe(200);
  const left = await detail(departed.api, departedPath);
  check(
    left.viewerState === "left_project" &&
      left.viewerCan?.includes(G.PROMPT) === false &&
      !left.viewerCan.includes(G.DIFF_VIEW),
    "departed creator keeps only the permitted view",
  );

  async function assign(person: Person, template: WorkSessionTemplate) {
    const res = await admin.put(`${path}/participants/${person.userId}/template`, {
      data: { template, expectedRevision: 0 },
    });
    expect(res.status(), "assign participant").toBe(200);
    const saved = WorkSessionParticipant.parse(await res.json());
    check(
      saved.sessionId === id &&
        saved.userId === person.userId &&
        saved.template === template &&
        saved.revision === 1,
      "participant ceiling",
    );
  }
  await assign(owner, "owner");
  for (const user of [peer, reader]) await assign(user, "collaborator");
  for (const user of [observer, follower]) await assign(user, "viewer");
  // The admission belongs to a remote creator. At dispatch the requesting
  // collaborator must also be allowed to use this device, independently of DIFF_VIEW.
  const unshared = await detail(reader.api, path);
  check(
    unshared.session.id === id && unshared.viewerCan?.includes(G.DIFF_VIEW) === true,
    "the session remains readable without device use",
  );
  const unavailable = await reader.api.get(`${path}/diff`);
  expect(unavailable.status(), "no checkout dispatch without device use").toBe(409);
  const refusal = await unavailable.text();
  expect(privateText.filter((text) => refusal.includes(text)).length, "no private checkout content").toBe(0);
  await share(reader);
  await share(peer);
  const followed = await follower.api.put(`${path}/follow`);
  expect(followed.status()).toBe(200);
  cleanup(async () => expect((await follower.api.delete(`${path}/follow`)).status()).toBe(200));
  const receipt = WorkSessionFollow.parse(await followed.json());
  check(receipt.following && receipt.sessionId === id, "private follow receipt");

  const open = async (person: Person) => {
    const { page, context } = await openAs(browser, person.actor, project);
    cleanup(() => context.close());
    const seen = watchSession(page, id, person.userId);
    seen.allowSummary = true;
    await page.goto(`${BASE_URL}/work-zone/${id}`);
    await expect.poll(() => seen.subscriptions, { timeout }).toBe(1);
    expect(page.viewportSize()?.width).toBe(project === "mobile" ? 390 : 1440);
    return { page, userId: person.userId, seen };
  };
  const checkPrivate = async (person: Person, read?: WorkSessionDetail) => {
    const view = read ?? (await detail(person.api, path));
    check(
      view.viewerCan?.includes(G.DIFF_VIEW) === false &&
        view.session.branch === null &&
        view.session.diffStat === null,
      "detail omits restricted changes",
    );
    const response = await person.api.get(sessions);
    expect(response.status()).toBe(200);
    const body: unknown = await response.json();
    expect(
      privateText.filter((text) => JSON.stringify(body).includes(text)).length,
      "no private marker on the list",
    ).toBe(0);
    const row = WorkSessionList.parse(body).sessions.find((s) => s.id === id);
    check(
      row?.branch === null && row.diffStat === null && !row.viewerCan?.includes(G.DIFF_VIEW),
      "list omits restricted changes",
    );
    const refused = await person.api.get(`${path}/diff`);
    expect(refused.status()).toBe(404);
    const denial = await refused.text();
    expect(
      [...privateText, title].filter((text) => denial.includes(text)).length,
      "no private denial content",
    ).toBe(0);
    return view;
  };
  return {
    id,
    path,
    title,
    async coordinate() {
      if (!coordinated) throw Error("Controlled host required");
      const release = () => writeFileSync(barrier, "", { mode: 0o600 });
      cleanup(async () => release());
      return { owner: await open(owner), observer: await open(observer), release };
    },
    peer: await open(peer),
    reader: await open(reader),
    withdraw,
    restore: () => rule(reader.userId, G.DIFF_VIEW, "allow"),
    async checkReaders() {
      const readOnly = await checkPrivate(observer);
      check(
        readOnly.session.id === id && readOnly.viewerCan?.includes(G.PROMPT) === false,
        "viewer cannot prompt",
      );
      check(
        (await checkPrivate(owner)).session.createdBy === owner.userId,
        "explicit deny applies to the owner",
      );
      check((await detail(approver.api, path)).viewerCan?.includes(G.APPROVE) === true, "separate approver");
      check(
        (await detail(follower.api, path)).following === true &&
          (await detail(admin, path)).following === false,
        "follow is private",
      );
      for (const route of [path, `${path}/diff`]) {
        const denied = await foreign.api.get(route);
        expect(denied.status()).toBe(404);
        const body = await denied.text();
        expect(
          [...privateText, title, id].filter((text) => body.includes(text)).length,
          "no cross-tenant metadata",
        ).toBe(0);
      }
      for (const p of [reader, peer]) {
        const visible = await detail(p.api, path);
        check(
          visible.viewerCan?.includes(G.PROMPT) === true &&
            visible.viewerCan.includes(G.DIFF_VIEW) &&
            visible.promptActions !== undefined &&
            visible.session.branch === "main" &&
            visible.session.diffStat?.files === 1,
          "current controls",
        );
        const response = await p.api.get(`${path}/diff`);
        expect(response.status(), "authorized checkout response").toBe(200);
        const patch = WorkSessionDiff.safeParse(await response.json()).data;
        check(
          patch?.files.length === 1 && patch.files[0]?.path === privateFile && patch.patch.includes(marker),
          "authorized checkout content",
        );
      }
    },
    currentReader: () => detail(reader.api, path),
    async checkWithdrawal(restricted: WorkSessionDetail) {
      await checkPrivate(reader, restricted);
      check((await detail(peer.api, path)).viewerCan?.includes(G.DIFF_VIEW) === true, "peer retains changes");
    },
    async remove() {
      await setAudience(admin, id, {
        kind: "people",
        userIds: [peer.userId, follower.userId, approver.userId, observer.userId],
      });
      expect((await reader.api.get(path)).status()).toBe(404);
    },
    reinstate: () => setAudience(admin, id, { kind: "project" }),
  };
}

async function detail(api: APIRequestContext, path: string) {
  const res = await api.get(path);
  expect(res.status(), "authorized detail").toBe(200);
  const body: unknown = await res.json();
  expect(
    privateText.filter((text) => JSON.stringify(body).includes(text)).length,
    "no patch or raw output in detail",
  ).toBe(0);
  return WorkSessionDetail.parse(body);
}

export async function accessFixture(
  browser: Browser,
  project: string,
  run: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void>,
  options?: { coordinated: true },
) {
  const steps: Array<() => Promise<unknown>> = [];
  try {
    const fixture = await prepare(
      browser,
      project,
      (step) => steps.push(step),
      options?.coordinated === true,
    );
    await run(fixture);
    const readers = [fixture.reader.seen, fixture.peer.seen];
    expect(readers.every((s) => !s.privateTextSeen)).toBe(true);
    expect(readers.every((s) => !s.privateSession)).toBe(true);
    expect(readers.every((s) => !s.malformedSummary)).toBe(true);
    expect(readers.every((s) => !s.unexpectedFiles)).toBe(true);
    expect(
      fixture.reader.seen.leaked + fixture.peer.seen.leaked,
      "no patch or raw output on either topic",
    ).toBe(0);
  } finally {
    let failures = 0;
    for (const step of steps.reverse()) {
      try {
        await step();
      } catch {
        failures++;
      }
    }
    expect.soft(failures, "release both sessions, grants, follow, team, device and identities").toBe(0);
  }
}
