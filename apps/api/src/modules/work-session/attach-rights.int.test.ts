import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, MeResponse, type SessionChildResult } from "@ocw/contracts";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, type TestClient, type TestStack, WEB_ORIGIN } from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import { setupAdmin } from "../../testing-dictation";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  workSessionCore,
} from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  connectWithProject,
  grantWorkHost,
  invite,
  pairDevice,
  setAudience,
  shareDevice,
  startSession,
} from "../../testing-workzone";

/**
 * ADR-0172: whoever may send a prompt to a session may attach their own files to it, with no rule created for them.
 * No file permission (`files_*`) is granted to anyone here unless a case says so: suites that grant them first hid that
 * nobody, the session's creator included, could attach without one. Real PostgreSQL, Redis and object storage.
 */

let storage: TestStorage;
let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let adminId: string;
let core: Awaited<ReturnType<typeof workSessionCore>>;
let folder: { device: FakeDevice; deviceId: string; projectId: string };
let png: { name: string; type: string; bytes: Buffer };
const pdf = { name: "notes.pdf", type: "application/pdf", bytes: Buffer.from("%PDF-1.4\n%%EOF\n") };

type Who = { client: TestClient; userId: string };

beforeAll(async () => {
  storage = await startTestStorage();
  stack = await startTestStack({ env: { ...storage.env, OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = (await setupAdmin(stack)).client;
  adminId = MeResponse.parse((await admin.request("GET", "/api/v1/me")).body).user.id;
  const host = await invite(stack, admin, "host@example.test", "Host", "developer");
  // The computer's owner is an ordinary member; the admin belongs to no team project.
  core = await workSessionCore(stack, admin, su, host.client);
  core.device.capabilities([CLAUDE_CATALOG], false);
  await grantWorkHost(stack, core.host.client, {
    deviceId: core.deviceId,
    projectId: core.projectId,
    runtime: "claude-code",
    maxMode: "acceptEdits",
  });
  await shareDevice(core.host.client, core.deviceId, core.requester.userId, "acceptEdits");
  const paired = await pairDevice(stack, core.host.client, "Folder laptop");
  const linked = await connectWithProject(stack, core.host.client, paired.token, {
    localId: "lp_folder",
    name: "Folder",
  });
  folder = { ...linked, deviceId: paired.deviceId };
  png = {
    name: "image.png",
    type: "image/png",
    bytes: await sharp({ create: { width: 48, height: 32, channels: 3, background: "#468" } })
      .png()
      .toBuffer(),
  };
}, 240_000);

afterAll(async () => {
  await folder?.device.close();
  await core?.device.close();
  await su?.end();
  await stack?.stop();
  await storage?.stop();
});

const team = { visibility: { kind: "project" } };
const session = (as: TestClient, title: string) =>
  startSession(as, core.device, core.projectId, { ...team, title });
const conversationOf = async (id: string) =>
  String(
    (await su.query("select conversation_id from app.work_sessions where id=$1", [id])).rows[0]
      .conversation_id,
  );
const presign = (as: TestClient, conversation: string, file: { name: string; type: string; bytes: Buffer }) =>
  as.request("POST", `/api/v1/conversations/${conversation}/attachments`, {
    filename: file.name,
    contentType: file.type,
    size: file.bytes.length,
  });

/** Both steps of an upload, for an image and for another type: what each person gets with no file rule. */
async function attaches(who: Who, id: string) {
  const conversation = await conversationOf(id);
  const ids: string[] = [];
  for (const file of [png, pdf]) ids.push(await uploadAttachment(who.client, conversation, file));
  const rights = (await sessionView(who.client, id)).viewerCan;
  expect(rights).toEqual(expect.arrayContaining([G.PROMPT, "attachment.upload"]));
  return ids;
}
async function refused(who: Who, id: string, status: number, denial?: object) {
  const conversation = await conversationOf(id);
  for (const file of [png, pdf]) {
    const res = await presign(who.client, conversation, file);
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    if (denial) expect((res.body!.error as { details: object }).details).toMatchObject(denial);
  }
}
const deny = async (userId: string, permission: string) => {
  const res = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: userId,
    permission,
    effect: "deny",
  });
  expect(res.status).toBe(200);
  return async () => {
    expect((await admin.request("DELETE", `/api/v1/permission-rules/${res.body!.id}`)).status).toBe(200);
  };
};
const raw = async (as: TestClient, path: string) =>
  (
    await fetch(`${stack.baseUrl}${path}`, {
      redirect: "manual",
      headers: { origin: WEB_ORIGIN, cookie: as.cookieHeader },
    })
  ).status;

describe("whoever may prompt a session may attach to it", () => {
  it("the creator on their own computer attaches, sends and sees the file they sent", async () => {
    const id = await session(core.host.client, "Own");
    const attachmentIds = await attaches(core.host, id);
    const sent = await core.host.client.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
      body: "Look at this",
      attachmentIds: [attachmentIds[0]],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    // Decided again when the prompt leaves for the computer: it takes the image.
    const command = await core.device.command("prompt", id);
    expect(command.payload.images).toHaveLength(1);
    const [prompt] = (await sessionView(core.host.client, id)).prompts;
    expect(prompt!.attachments!.map((a) => a.id)).toEqual([attachmentIds[0]]);
    const file = `/api/v1/attachments/${attachmentIds[0]}`;
    expect(await raw(core.host.client, `${file}/preview`)).toBe(302);

    // Nothing else opened: not the original, not another reader's view of it, not the session's file rights.
    expect(await raw(core.host.client, `${file}/download`)).toBe(404);
    expect((await sessionView(core.teammate.client, id)).prompts[0]!.attachments ?? []).toEqual([]);
    expect(await raw(core.teammate.client, `${file}/preview`)).toBe(404);
    const rights = (await sessionView(core.host.client, id)).viewerCan!;
    for (const right of [G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE, G.FILES_DOWNLOAD])
      expect(rights).not.toContain(right);
  });

  it("an organization admin in a session of their own, on their own computer", async () => {
    const { token } = await pairDevice(stack, admin, "Admin laptop");
    const own = await connectWithProject(stack, admin, token, { localId: "lp_admin", name: "Admin" });
    try {
      const id = await startSession(admin, own.device, own.projectId, { title: "Mine" });
      await attaches({ client: admin, userId: adminId }, id);
    } finally {
      await own.device.close();
    }
  });

  it("a creator on someone else's computer, its owner, an admin and a project member", async () => {
    const id = await session(core.requester.client, "On the host");
    for (const who of [core.requester, core.host, { client: admin, userId: adminId }, core.teammate])
      await attaches(who, id);
    // Outside the project or the organization the session does not exist.
    for (const who of [core.denied, core.outsider]) await refused(who, id, 404);
  });

  it("templates: a collaborator attaches; a reviewer and a viewer, who cannot prompt, do not", async () => {
    const id = await session(core.host.client, "Templates");
    await grantSessionActions(admin, adminId, [G.FULL_CONTROL]);
    let expectedRevision = 0;
    for (const template of ["owner", "collaborator", "reviewer", "viewer"] as const) {
      const set = await admin.request(
        "PUT",
        `/api/v1/work-sessions/${id}/participants/${core.teammate.userId}/template`,
        { template, expectedRevision: expectedRevision++ },
      );
      expect(set.status, JSON.stringify(set.body)).toBe(200);
      if (template === "owner" || template === "collaborator") await attaches(core.teammate, id);
      else await refused(core.teammate, id, 403, { permission: G.PROMPT, reason: "session_template" });
    }
  });

  it("a person who was only given the folder", async () => {
    const shared = await core.host.client.request(
      "PUT",
      `/api/v1/projects/${folder.projectId}/grants/user/${core.denied.userId}`,
      { maxMode: "acceptEdits" },
    );
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    const id = await startSession(core.host.client, folder.device, folder.projectId, { title: "Folder" });
    await setAudience(core.host.client, id, { kind: "project" });
    await attaches(core.denied, id);
    await refused(core.teammate, id, 404);
  });

  it("a session with children, the child, and one that has read outside or limited content", async () => {
    const parent = await session(core.host.client, "Lead");
    const ask = await core.host.client.request("POST", `/api/v1/work-sessions/${parent}/prompts`, {
      body: "Lead the work",
    });
    expect(ask.status).toBe(200);
    const cmd = await core.device.command("prompt", parent);
    core.device.ack(cmd.id);
    core.device.event(parent, { type: "prompt.started", promptId: cmd.payload.promptId });
    await deviceBarrier(core.device);
    const requestId = randomUUID();
    core.device.send({
      type: "session.child",
      requestId,
      sessionId: parent,
      promptId: cmd.payload.promptId,
      call: { tool: "start_child", input: { task: "Review" } },
    });
    const answer = await core.device.next(
      (f) => f.type === "session.child.result" && f.requestId === requestId,
      30_000,
    );
    const result = answer.result as SessionChildResult;
    if (!result.ok) throw new Error(JSON.stringify(result));
    const child = result.children[0]!.id;
    await attaches(core.host, parent);
    await attaches(core.host, child);
    await su.query("update app.work_sessions set tainted_at=now() where id=any($1)", [[parent, child]]);
    await attaches(core.host, parent);
    await attaches(core.host, child);
  });

  it("follows the session when it changes hands", async () => {
    await su.query("update app.devices set host_kind='service' where id=$1", [core.deviceId]);
    try {
      const id = await session(core.host.client, "Handed over");
      const taken = await core.requester.client.request("POST", `/api/v1/work-sessions/${id}/assign`);
      expect(taken.status, JSON.stringify(taken.body)).toBe(200);
      expect((await sessionView(core.requester.client, id)).session.createdBy).toBe(core.requester.userId);
      await attaches(core.requester, id);
      await attaches(core.host, id);
    } finally {
      await su.query("update app.devices set host_kind='desktop' where id=$1", [core.deviceId]);
    }
  });
});

describe("what still refuses", () => {
  it("a denied prompt or upload, at each step, and an archived session", async () => {
    const id = await session(core.host.client, "Refusals");
    const conversation = await conversationOf(id);
    for (const permission of [G.PROMPT, "attachment.upload"]) {
      const pending = await uploadAttachment(core.host.client, conversation, png, { complete: false });
      const ready = await uploadAttachment(core.host.client, conversation, png);
      const undo = await deny(core.host.userId, permission);
      try {
        await refused(core.host, id, 403, { permission, reason: "denied_by_rule" });
        expect((await sessionView(core.host.client, id)).viewerCan).not.toContain(permission);
        const done = await core.host.client.request("POST", `/api/v1/attachments/${pending}/complete`);
        expect(done.status).toBe(403);
        const sent = await core.host.client.request("POST", `/api/v1/work-sessions/${id}/prompts`, {
          body: "Look",
          attachmentIds: [ready],
        });
        expect(sent.status).toBe(403);
        expect((await sessionView(core.host.client, id)).prompts).toEqual([]);
      } finally {
        await undo();
      }
    }
    expect((await core.host.client.request("POST", `/api/v1/work-sessions/${id}/archive`)).status).toBe(200);
    await eventually(async () => (await sessionView(core.host.client, id)).session.status === "archived");
    await refused(core.host, id, 409);
  });
});

describe("other places a person attaches", () => {
  it("channels, AI chats and the personal agent never depended on the session's file rights", async () => {
    const { client } = core.host;
    const { channels } = (await client.request("GET", "/api/v1/channels")).body as {
      channels: { id: string }[];
    };
    const general = channels[0]!.id;
    const chat = await client.request("POST", "/api/v1/ai-chats/drafts", {});
    expect(chat.status, JSON.stringify(chat.body)).toBe(201);
    const personal = await client.request("POST", "/api/v1/agents/personal", {});
    expect(personal.status, JSON.stringify(personal.body)).toBe(200);
    const agentId = (personal.body!.agent as { id: string }).id;
    const agentChat = await client.request("POST", `/api/v1/agents/${agentId}/chats`, { body: "Hello" });
    expect(agentChat.status, JSON.stringify(agentChat.body)).toBe(200);
    const conversations = [
      general,
      String(chat.body!.id),
      String(personal.body!.dmId),
      (agentChat.body!.chat as { id: string }).id,
    ];
    for (const conversation of conversations)
      for (const file of [png, pdf]) await uploadAttachment(client, conversation, file);
  });
});
