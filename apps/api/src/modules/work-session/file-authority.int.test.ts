import { AttachmentLink, WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack, WEB_ORIGIN } from "../../testing";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { grantSessionActions, sessionView, workSessionCore } from "../../testing-work-session-core";
import { startSession } from "../../testing-workzone";
import * as work from "./index";

let stack: TestStack;
let storage: TestStorage;
let su: pg.Client;
let admin: TestClient;
let core: Awaited<ReturnType<typeof workSessionCore>>;
let image: { name: string; type: string; bytes: Buffer };
let session: string;
let conversation: string;

const path = (id: string, part: string) => `/api/v1/attachments/${id}/${part}`;
const revoke = async (id: string) => {
  expect((await admin.request("DELETE", `/api/v1/permission-rules/${id}`)).status).toBe(200);
};
async function get(client: TestClient, link: string) {
  const url = new URL(link, stack.baseUrl);
  expect(url.origin === stack.baseUrl).toBe(true);
  return fetch(url, { redirect: "manual", headers: { origin: WEB_ORIGIN, cookie: client.cookieHeader } });
}
const submit = (fileId: string) =>
  admin.request("POST", `/api/v1/work-sessions/${session}/prompts`, {
    body: "Review",
    attachmentIds: [fileId],
  });

beforeAll(async () => {
  storage = await startTestStorage();
  stack = await startTestStack({ env: storage.env, useListenerOrigin: true });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Owner",
    email: "owner@example.test",
    password: "local-test-password",
    orgName: "File decisions",
  });
  expect(setup.status).toBe(200);
  core = await workSessionCore(stack, admin, su);
  await grantSessionActions(
    admin,
    core.host.userId,
    [G.FULL_CONTROL, G.FILES_VIEW, G.FILES_SHARE],
    core.unitId,
  );
  session = await startSession(admin, core.device, core.projectId, {
    visibility: { kind: "project" },
    title: "Shared",
  });
  conversation = (await sessionView(admin, session)).session.conversationId;
  const assigned = await admin.request(
    "PUT",
    `/api/v1/work-sessions/${session}/participants/${core.teammate.userId}/template`,
    {
      template: "collaborator",
      expectedRevision: 0,
    },
  );
  expect(assigned.status).toBe(200);
  image = {
    name: "review.png",
    type: "image/png",
    bytes: await sharp({ create: { width: 48, height: 48, channels: 3, background: "#468" } })
      .png()
      .toBuffer(),
  };
}, 180_000);

afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
  await storage?.stop();
});

it("Alex downloads only the currently allowed shared file", async () => {
  const { client: alex, userId } = core.teammate;
  const fileId = await uploadAttachment(admin, conversation, image);
  const unrelated = await uploadAttachment(admin, conversation, image);
  expect((await submit(fileId)).status).toBe(200);
  const command = await core.device.command("prompt", session);
  core.device.ack(command.id);
  const wildcard = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: userId,
    permission: "work_session.*",
    effect: "allow",
    scopeUnitId: core.unitId,
  });
  expect(wildcard.status).toBe(200);
  const download = path(fileId, "download");
  const link = path(fileId, "link");
  expect((await get(alex, download)).status).toBe(404);
  expect((await get(admin, download)).status).toBe(404);
  const view = await grantSessionActions(admin, userId, [G.FILES_VIEW], core.unitId);
  const preview = await get(alex, path(fileId, "preview"));
  expect(preview.status).toBe(302);
  const rendition = await get(alex, preview.headers.get("location")!);
  expect(rendition.status).toBe(200);
  expect(rendition.headers.get("content-type")).toBe("image/webp");
  expect(Buffer.from(await rendition.arrayBuffer()).equals(image.bytes)).toBe(false);
  expect((await get(alex, download)).status).toBe(404);
  expect((await get(alex, link)).status).toBe(404);
  await grantSessionActions(admin, core.host.userId, [G.FILES_DOWNLOAD], core.unitId);
  const grants = await grantSessionActions(admin, userId, [G.FILES_DOWNLOAD], core.unitId);
  for (const participant of [admin, alex]) {
    const issued = await get(participant, download);
    expect(issued.status).toBe(302);
    const original = await get(participant, issued.headers.get("location")!);
    expect(original.status).toBe(200);
    expect(original.headers.get("cache-control")).toContain("no-store");
    expect(Buffer.from(await original.arrayBuffer()).equals(image.bytes)).toBe(true);
  }
  expect((await get(alex, path(unrelated, "download"))).status).toBe(404);
  const issued = AttachmentLink.parse((await alex.request("GET", link)).body);
  expect((await get(alex, issued.url)).status).toBe(200);
  const audit = await su.query(
    "select actor_id,user_id,device_id,session_id,metadata from app.audit_events where resource_id=$1 and action='attachment.downloaded' and organization_id=$2 and user_id=$3",
    [fileId, core.organizationId, userId],
  );
  expect(audit.rows).toEqual(
    Array.from({ length: 2 }, () => ({
      actor_id: userId,
      user_id: userId,
      device_id: core.deviceId,
      session_id: session,
      metadata: { attachmentId: fileId, conversationId: conversation },
    })),
  );
  for (const reader of [core.requester.client, core.outsider.client]) {
    expect((await get(reader, issued.url)).status).toBe(404);
    expect((await get(reader, link)).status).toBe(404);
  }
  const check = (target: string, organizationId = core.organizationId) =>
    stack.built.core.db.withTenant({ organizationId, userId }, (tx) =>
      work.decideWorkSessionFileAccess(tx, { kind: "user", userId }, G.FILES_DOWNLOAD, target, fileId),
    );
  expect(await check(session)).toBe(true);
  expect(await check(conversation)).toBe(false);
  expect(await check(session, core.foreignOrg)).toBe(false);
  await revoke(String(wildcard.body!.id));
  const noRead = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: userId,
    permission: G.VIEW,
    effect: "deny",
    scopeUnitId: core.unitId,
  });
  expect(noRead.status).toBe(200);
  expect((await get(alex, issued.url)).status).toBe(404);
  expect((await get(alex, preview.headers.get("location")!)).status).toBe(404);
  await revoke(String(noRead.body!.id));
  expect(await check(session)).toBe(true);
  await revoke(grants.get(G.FILES_DOWNLOAD)!);
  expect((await get(alex, issued.url)).status).toBe(404);
  expect((await get(alex, link)).status).toBe(404);
  await grantSessionActions(admin, userId, [G.FILES_DOWNLOAD], core.unitId);
  await revoke(view.get(G.FILES_VIEW)!);
  expect((await get(alex, issued.url)).status).toBe(404);
  expect((await get(alex, path(fileId, "preview"))).status).toBe(404);
  await grantSessionActions(admin, userId, [G.FILES_VIEW], core.unitId);
  expect(await check(session)).toBe(true);
  await su.query("update app.attachments set work_prompt_id=null,work_prompt_position=null where id=$1", [
    fileId,
  ]);
  expect((await get(alex, issued.url)).status).toBe(404);
  expect(await check(session)).toBe(false);
  const rights = (await sessionView(alex, session)).viewerCan;
  expect(rights).toEqual(expect.arrayContaining([G.PROMPT, G.QUEUE]));
  expect((await submit(fileId)).status).toBe(200);
  expect(await check(session)).toBe(true);
  expect((await admin.request("POST", `/api/v1/members/${userId}/deactivate`)).status).toBe(200);
  expect(await check(session)).toBe(false);
});

it("withdrawal between upload and publication leaves no shared prompt", async () => {
  const fileId = await uploadAttachment(admin, conversation, image);
  const deny = await admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: core.host.userId,
    permission: "attachment.upload",
    effect: "deny",
    scopeUnitId: core.unitId,
  });
  expect(deny.status).toBe(200);
  try {
    const before = await sessionView(admin, session);
    expect((await submit(fileId)).status).toBe(403);
    expect((await sessionView(admin, session)).prompts).toEqual(before.prompts);
  } finally {
    await revoke(String(deny.body!.id));
  }
});
