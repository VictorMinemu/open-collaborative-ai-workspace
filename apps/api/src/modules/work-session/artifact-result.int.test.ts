import { createHash, randomUUID } from "node:crypto";
import {
  AiChatSnapshot,
  WORK_SESSION_GRAINS as G,
  Id,
  MeResponse,
  MessagePage,
  type PostArtifactResultRequest,
  PostArtifactResultResponse,
  SessionArtifactLink,
  SessionArtifactList,
  SessionArtifactShare,
  ThreadResponse,
  WorkLaunchReview,
} from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TestClient, WEB_ORIGIN } from "../../testing";
import { completionFixture } from "../../testing-artifacts";
import { deviceBarrier, grantSessionActions } from "../../testing-work-session-core";
import { settled } from "../../testing-workzone";
import { isWorkCardNotice } from "../chat";
import { artifactStoragePolicy } from "./artifact-access";

type Fixture = Awaited<ReturnType<typeof completionFixture>>;
type File = Awaited<ReturnType<Fixture["publish"]>>;
type Destination = PostArtifactResultRequest["destination"];
let fixture: Fixture;

const files = () => `/api/v1/work-sessions/${fixture.f.sessionId}/artifacts`;
const messages = (id: string) => `/api/v1/conversations/${id}/messages`;
async function channel(name: string) {
  const { f } = fixture;
  const response = await f.owner.client.request("POST", "/api/v1/channels", { name, visibility: "private" });
  expect(response.status).toBe(200);
  const id = Id.parse(response.body?.id);
  for (const user of [f.collaborator, f.preview, f.host]) {
    const added = await f.owner.client.request("POST", `/api/v1/channels/${id}/members`, {
      kind: "user",
      id: user.userId,
    });
    expect(added.status).toBe(200);
  }
  return id;
}

function request(file: File, destination: Destination): PostArtifactResultRequest {
  return { operationId: randomUUID(), expectedArtifactVersion: file.version, destination };
}
function post(file: File, body: unknown, client = fixture.f.owner.client) {
  return client.request("POST", `${files()}/${file.artifactId}/result`, body);
}

function link(
  file: File,
  origin: PostArtifactResultResponse,
  actor: TestClient,
  action: "preview" | "download" = "download",
) {
  return actor.request("POST", `${files()}/${file.artifactId}/links`, {
    version: file.version,
    origin,
    action,
  });
}

async function issue(file: File, origin: PostArtifactResultResponse, actor: TestClient) {
  const response = await link(file, origin, actor);
  expect(response.status).toBe(200);
  const parsed = SessionArtifactLink.safeParse(response.body);
  if (!parsed.success) throw Error("Missing result link");
  return parsed.data.url;
}

async function redeem(url: string, viewer: TestClient, expected?: Buffer) {
  const response = await fetch(fixture.f.stack.baseUrl + url, {
    headers: { cookie: viewer.cookieHeader, origin: WEB_ORIGIN },
    redirect: "manual",
  });
  expect(response.status).toBe(expected ? 200 : 404);
  expect(response.headers.get("location")).toBeNull();
  if (expected) {
    const hash = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");
    expect(hash(Buffer.from(await response.arrayBuffer()))).toBe(hash(expected));
  }
}

async function deny(permission: string) {
  const { f } = fixture;
  const response = await f.admin.request("POST", "/api/v1/permission-rules", {
    subjectKind: "user",
    subjectId: f.owner.userId,
    permission,
    effect: "deny",
  });
  expect(response.status).toBe(200);
  return Id.parse(response.body?.id);
}

async function managerItem(file: File) {
  const list = await fixture.f.owner.client.request("GET", files());
  expect(list.status).toBe(200);
  return SessionArtifactList.parse(list.body).items.find((row) => row.artifactId === file.artifactId);
}

describe("checked destinations", () => {
  beforeAll(async () => {
    fixture = await completionFixture();
  }, 180000);
  afterAll(async () => {
    await fixture?.f.close();
  });

  it("marks the revision posted only for the publisher, including another client", async () => {
    const { f } = fixture;
    const file = await fixture.publish();
    const input = request(file, { kind: "channel", conversationId: await channel(randomUUID()) });
    expect(await managerItem(file)).toMatchObject({ canShare: true, resultPosted: false });
    const reply = await post(file, input);
    expect(reply.status).toBe(200);
    const row = async (client: TestClient) =>
      SessionArtifactList.parse((await client.request("GET", files())).body).items.find(
        (item) => item.artifactId === file.artifactId,
      );
    expect(await row(f.remote!)).toMatchObject({ canShare: true, resultPosted: true });
    expect(await row(f.preview.client)).not.toHaveProperty("resultPosted");
    expect((await post(file, input)).body).toEqual(reply.body);
    expect((await post(file, { ...input, operationId: randomUUID() })).status).toBe(404);
    expect((await managerItem(file))?.shares).toHaveLength(2);
    const limit = await deny(G.FULL_CONTROL);
    try {
      const publisher = await managerItem(file);
      expect(publisher).toMatchObject({ canShare: false, resultPosted: true });
      expect(publisher?.shares).toBeUndefined();
      expect((await post(file, input)).status).toBe(404);
    } finally {
      await f.revoke(limit);
    }
  }, 30000);

  it("reprojects a lone neutral result on grant, revoke and regrant using only a message marker", async () => {
    const { f } = fixture;
    const conversationId = await channel(randomUUID());
    const file = await fixture.publish(undefined, [f.collaborator.userId]);
    const posted = await post(file, request(file, { kind: "channel", conversationId }));
    const { messageId } = PostArtifactResultResponse.parse(posted.body);
    const read = async () => {
      const reply = await f.preview.client.request("GET", messages(conversationId));
      const page = MessagePage.parse(reply.body);
      expect(page.messages).toHaveLength(1);
      expect(page.messages[0]).toMatchObject({ id: messageId, body: "Work Zone update" });
      return page.messages[0]?.card?.workCard;
    };
    expect(await read()).toBeUndefined();
    const path = `${files()}/${file.artifactId}/shares`;
    let grant: SessionArtifactShare | undefined;
    for (const [index, add] of [true, false, true].entries()) {
      const result = await f.owner.client.request(add ? "POST" : "DELETE", path, {
        version: file.version,
        ...(add ? { recipientId: f.preview.userId } : {}),
        shareId: grant?.shareId ?? null,
        expectedGeneration: grant?.generation ?? 0,
      });
      expect(result.status).toBe(200);
      grant = SessionArtifactShare.parse(result.body);
      const updates = await f.deps.core.db.withTenant(f.actor(), (tx) =>
        tx.execute(sql`select payload from app.stream_events
            where stream_id=${`conv:${conversationId}`} and type='message.updated' order by seq`),
      );
      expect(updates.rows).toHaveLength(index + 1);
      expect(updates.rows[index]?.payload).toEqual({ workCard: { messageId } });
      if (add) expect(await read()).toMatchObject({ kind: "result", artifactId: file.artifactId });
      else expect(await read()).toBeUndefined();
    }
  }, 30000);

  it("posts exactly once to the selected channel without adding an artifact share", async () => {
    const { f } = fixture;
    const name = `release-${randomUUID().slice(0, 8)}`;
    const one = await channel(name);
    const two = await channel(name + "-2");
    const bytes = Buffer.from("A private release note.");
    const file = await fixture.publish(bytes);
    const input = request(file, { kind: "channel", conversationId: two });
    const before = (await managerItem(file))?.shares;
    expect(before).toHaveLength(2);
    for (const other of [f.collaborator, f.host, f.preview, f.group.outsider])
      expect((await post(file, input, other.client)).status).toBe(404);
    expect((await post(file, { ...input, expectedArtifactVersion: file.version + 1 })).status).toBe(404);
    expect((await post(file, request(file, { kind: "ai_origin" }))).status).toBe(404);
    expect((await post(file, { ...input, actorId: f.owner.userId })).status).toBe(400);
    expect(
      (
        await f.owner.client.request(
          "POST",
          `/api/v1/work-sessions/${randomUUID()}/artifacts/${file.artifactId}/result`,
          input,
        )
      ).status,
    ).toBe(404);
    const [reply, retry] = await Promise.all([post(file, input), post(file, input, f.remote)]);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toContain("no-store");
    const receipt = PostArtifactResultResponse.parse(reply.body);
    const { messageId } = receipt;
    expect(retry.body).toEqual(receipt);
    expect((await post(file, input)).body).toEqual(reply.body);
    expect((await managerItem(file))?.shares).toEqual(before);
    const page = async (conversationId: string, client = f.collaborator.client) =>
      MessagePage.parse((await client.request("GET", messages(conversationId))).body).messages;
    expect(await page(one)).toHaveLength(0);
    const live = await page(two);
    expect(live).toHaveLength(1);
    expect(live[0]?.id).toBe(messageId);
    expect(live[0]?.card?.workCard).toMatchObject({
      kind: "result",
      sessionId: f.sessionId,
      artifactId: file.artifactId,
      artifactVersion: file.version,
    });
    const hidden = await page(two, f.host.client);
    expect(hidden[0]?.body).toBe("Work Zone update");
    expect(hidden[0]?.card).toBeUndefined();
    expect(
      (await post(file, { ...input, destination: { kind: "channel", conversationId: one } })).status,
    ).toBe(404);
    expect((await post(file, { ...input, operationId: randomUUID() })).status).toBe(404);
    const reader = f.collaborator.client;
    const url = await issue(file, receipt, reader);
    await redeem(url, reader, bytes);
    const different = await fixture.publish(Buffer.from("Different approved file."));
    expect((await link(different, receipt, reader)).status).toBe(404);
    const shareDeny = await deny(G.FILES_SHARE);
    try {
      expect((await post(file, input)).status).toBe(404);
      expect((await page(two))[0]?.card).toBeUndefined();
      await redeem(url, reader);
    } finally {
      await f.revoke(shareDeny);
    }
    expect((await post(file, input)).body).toEqual(receipt);
    for (const other of [f.preview, f.host, f.group.outsider]) {
      expect((await link(file, receipt, other.client)).status).toBe(404);
      await redeem(url, other.client);
    }
    expect((await link(file, receipt, f.preview.client, "preview")).status).toBe(200);
    const copy = new TestClient(f.stack.baseUrl);
    const identity = MeResponse.parse((await reader.request("GET", "/api/v1/me")).body);
    expect(
      (
        await copy.request("POST", "/api/auth/sign-in/email", {
          email: identity.user.email,
          password: "yet-another-long-password",
        })
      ).status,
    ).toBe(200);
    await redeem(url, copy);
    await redeem(await issue(file, receipt, copy), copy, bytes);
    for (const change of [{ messageId: randomUUID() }, { generation: randomUUID() }])
      expect((await link(file, { ...receipt, ...change }, reader)).status).toBe(404);
    expect((await link({ ...file, version: file.version + 1 }, receipt, reader)).status).toBe(404);
    const grant = before?.find((g) => g.recipientId === f.collaborator.userId);
    if (!grant) throw Error("Missing publication grant");
    const revoked = await f.owner.client.request("DELETE", `${files()}/${file.artifactId}/shares`, {
      version: file.version,
      shareId: grant.shareId,
      expectedGeneration: grant.generation,
    });
    expect(revoked.status).toBe(200);
    await redeem(url, reader);
    expect((await link(file, receipt, reader)).status).toBe(404);
    expect((await page(two))[0]?.card).toBeUndefined();
  }, 30000);

  it("requires a live root in the chosen conversation and invalidates a previously working link", async () => {
    const { f } = fixture;
    const conversationId = await channel(randomUUID());
    const other = await channel(randomUUID());
    const root = await f.owner.client.request("POST", messages(conversationId), { body: "Review here" });
    const threadRootId = Id.parse(root.body?.id);
    const bytes = Buffer.from("Exact thread result.");
    const file = await fixture.publish(bytes);
    const input = request(file, { kind: "thread", conversationId, threadRootId });
    expect(
      (await post(file, { ...input, destination: { ...input.destination, conversationId: other } })).status,
    ).toBe(404);
    const result = await post(file, input);
    expect(result.status).toBe(200);
    const receipt = PostArtifactResultResponse.parse(result.body);
    const reader = f.collaborator.client;
    const page = async () =>
      ThreadResponse.parse((await reader.request("GET", `/api/v1/messages/${threadRootId}/thread`)).body);
    const first = await page();
    expect(first.replies).toHaveLength(1);
    expect(first.replies[0]?.card?.workCard).toMatchObject({
      kind: "result",
      generation: receipt.generation,
      artifactId: file.artifactId,
    });
    const url = await issue(file, receipt, reader);
    await redeem(url, reader, bytes);
    const denied = await deny("channel.post");
    try {
      expect((await post(file, input)).status).toBe(404);
    } finally {
      await f.revoke(denied);
    }
    expect((await post(file, input)).body).toEqual(receipt);
    expect((await f.owner.client.request("DELETE", `/api/v1/messages/${threadRootId}`)).status).toBe(200);
    expect((await page()).replies[0]?.card).toBeUndefined();
    expect((await post(file, input)).status).toBe(404);
    expect((await link(file, receipt, reader)).status).toBe(404);
    expect(await managerItem(file)).toMatchObject({ canShare: true, resultPosted: true });
    await redeem(url, reader);
  }, 30000);

  it("does not accept a tainted checkout without a reviewed AI launch", async () => {
    const { f } = fixture;
    const marker = Error("Restore checkout");
    await expect(
      f.deps.core.db.withTenant(f.actor(), async (tx) => {
        expect(await artifactStoragePolicy(tx, f.deps.core, f.sessionId)).not.toBeNull();
        await tx.execute(sql`update app.work_sessions set tainted_at=now() where id=${f.sessionId}`);
        expect(await artifactStoragePolicy(tx, f.deps.core, f.sessionId)).toBeNull();
        throw marker;
      }),
    ).rejects.toBe(marker);
  });
});

type ReviewedHost = Parameters<NonNullable<Parameters<typeof completionFixture>[0]>>[0];
async function startReviewed({ group, peer, stack }: ReviewedHost, review: WorkLaunchReview) {
  const owner = group.requester.client;
  const session = "/api/v1/work-sessions";
  const { organizationId } = group;
  const { operationId, reviewId, revision, fingerprint } = review;
  const start = await owner.request("POST", session, {
    operationId,
    origin: { operationId, reviewId, revision, fingerprint, confirmed: true },
  });
  expect(start.status).toBe(200);
  const id = Id.parse(start.body?.id);
  const command = await peer.command("session.start", id);
  expect(command.payload.checkout).toBe(1);
  peer.ack(command.id);
  peer.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: randomUUID(),
    startCommandId: command.id,
    checkout: { kind: "commit", baseSha: "a".repeat(40) },
  });
  peer.event(id, { type: "session.state", status: "idle" });
  const prompt = await peer.command("prompt", id);
  peer.ack(prompt.id);
  peer.emitTurn(id, { promptId: Id.parse(prompt.payload.promptId), text: "Reviewed." });
  peer.ack((await peer.command("diff.request", id)).id);
  await deviceBarrier(peer);
  await settled(stack, organizationId);
  return id;
}

describe.each(["channel", "thread"] as const)("%s launch", (kind) => {
  it("freezes collaborator eligibility but still needs the live share and download rule", async () => {
    let destination!: Destination;
    fixture = await completionFixture(async (setup) => {
      const { admin, group } = setup;
      const { requester, host, teammate, sponsor, projectId, deviceId } = group;
      const owner = requester.client;
      const adminId = MeResponse.parse((await admin.request("GET", "/api/v1/me")).body).user.id;
      expect(
        (
          await admin.request("POST", `/api/v1/units/${group.unitId}/members`, {
            userId: adminId,
            role: "member",
          })
        ).status,
      ).toBe(200);
      const created = await owner.request("POST", "/api/v1/channels", {
        name: randomUUID(),
        visibility: "private",
      });
      expect(created.status).toBe(200);
      const conversationId = Id.parse(created.body?.id);
      const participants = [teammate.userId, host.userId, sponsor.userId, adminId];
      for (const id of participants) {
        const added = await owner.request("POST", `/api/v1/channels/${conversationId}/members`, {
          kind: "user",
          id,
        });
        expect(added.status).toBe(200);
      }
      destination =
        kind === "channel"
          ? { kind, conversationId }
          : {
              kind,
              conversationId,
              threadRootId: Id.parse(
                (await owner.request("POST", messages(conversationId), { body: "Check the plan." })).body?.id,
              ),
            };
      const readReview = async () => {
        const result = await owner.request("POST", "/api/v1/work-sessions/launch-review", {
          operationId: randomUUID(),
          source: destination,
          projectId,
          deviceId,
          runtime: "claude-code",
          settings: { model: "sonnet", permissionMode: "default" },
          task: "Write the plan.",
          readerIds: [requester.userId, ...participants],
        });
        expect(result.status).toBe(200);
        return WorkLaunchReview.parse(result.body);
      };
      const eligible = (review: WorkLaunchReview) =>
        review.readers.filter((r) => r.permissions.includes(G.FILES_DOWNLOAD)).map((r) => r.userId);
      const denied = await admin.request("POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId: teammate.userId,
        permission: G.FILES_DOWNLOAD,
        effect: "deny",
      });
      expect(denied.status).toBe(200);
      expect(eligible(await readReview())).toEqual([]);
      expect(
        (await admin.request("DELETE", `/api/v1/permission-rules/${Id.parse(denied.body?.id)}`)).status,
      ).toBe(200);
      const review = await readReview();
      expect(eligible(review)).toEqual([teammate.userId]);
      return startReviewed(setup, review);
    });
    const { f } = fixture;
    try {
      const reader = f.collaborator.client;
      const bytes = Buffer.from("Shared work plan.\n".repeat(320) + "Private final line.");
      const privateFile = await fixture.publish(bytes, [f.preview.userId]);
      const shared = await fixture.publish(bytes, [f.collaborator.userId, f.preview.userId]);
      const requestLink = (file: File, client = reader) =>
        client.request("POST", `${files()}/${file.artifactId}/links`, {
          version: file.version,
          action: "download",
        });
      expect((await requestLink(privateFile)).status).toBe(404);
      await f.grant(f.preview.userId, [G.FILES_DOWNLOAD]);
      expect((await requestLink(shared, f.preview.client)).status).toBe(404);
      const issueDownload = async () => {
        const link = await requestLink(shared);
        expect(link.status).toBe(200);
        return SessionArtifactLink.parse(link.body).url;
      };
      await redeem(await issueDownload(), reader, bytes);
      const publication = await post(shared, request(shared, destination));
      expect(publication.status).toBe(200);
      const receipt = PostArtifactResultResponse.parse(publication.body);
      const previewLink = await link(shared, receipt, reader, "preview");
      expect(previewLink.status).toBe(200);
      const previewUrl = SessionArtifactLink.parse(previewLink.body).url;
      const preview = await fetch(f.stack.baseUrl + previewUrl, {
        headers: { cookie: reader.cookieHeader, origin: WEB_ORIGIN },
        redirect: "manual",
      });
      expect(preview.status).toBe(200);
      expect(preview.headers.get("content-disposition")).toBe("inline");
      const derivative = await preview.text();
      expect(derivative).toContain("Shared work plan.");
      expect(derivative).not.toContain("Private final line.");
      const previous = await issue(shared, receipt, reader);
      await redeem(previous, reader, bytes);
      const share = (await managerItem(shared))?.shares?.find((s) => s.recipientId === f.collaborator.userId);
      if (!share) throw Error("Missing reviewed share");
      const path = `${files()}/${shared.artifactId}/shares`;
      const grant = { version: shared.version, shareId: share.shareId, expectedGeneration: share.generation };
      expect((await f.owner.client.request("DELETE", path, grant)).status).toBe(200);
      for (const action of ["preview", "download"] as const)
        expect((await link(shared, receipt, reader, action)).status).toBe(404);
      await redeem(previous, reader);
      await redeem(previewUrl, reader);
      expect(
        (await f.owner.client.request("POST", path, { ...grant, recipientId: f.collaborator.userId })).status,
      ).toBe(200);
      await redeem(previous, reader);
      await redeem(previewUrl, reader);
      await redeem(await issue(shared, receipt, reader), reader, bytes);
      const originLink = await issue(shared, receipt, reader);
      const earlier = await issueDownload();
      await f.revoke(Id.parse(f.collaboratorRules.get(G.FILES_DOWNLOAD)));
      expect((await requestLink(shared)).status).toBe(404);
      await redeem(earlier, reader);
      await redeem(originLink, reader);
      expect((await link(shared, receipt, reader)).status).toBe(404);
      expect((await link(shared, receipt, reader, "preview")).status).toBe(200);
    } finally {
      await f.close();
    }
  }, 180000);
});

describe("AI origin", () => {
  let conversationId: string;
  let downloadRule: string;
  function reviewedFixture(granted: boolean) {
    return completionFixture(async (setup) => {
      const { admin, group } = setup;
      const { requester, host, teammate, sponsor, projectId, deviceId } = group;
      const owner = requester.client;
      const adminId = MeResponse.parse((await admin.request("GET", "/api/v1/me")).body).user.id;
      // The mandatory administrator also needs a seat in both reviewed audiences.
      expect(
        (
          await admin.request("POST", `/api/v1/units/${group.unitId}/members`, {
            userId: adminId,
            role: "member",
          })
        ).status,
      ).toBe(200);
      const draft = await owner.request("POST", "/api/v1/ai-chats/drafts", {});
      expect(draft.status).toBe(201);
      conversationId = Id.parse(draft.body?.id);
      const chat = `/api/v1/ai-chats/${conversationId}`;
      for (const { userId } of [host, teammate, sponsor, { userId: adminId }]) {
        const grant = await owner.request("POST", `${chat}/grants`, {
          subject: { kind: "user", id: userId },
          level: userId === teammate.userId ? "chat" : "view",
        });
        expect(grant.status).toBe(201);
      }
      const turn = await teammate.client.request("POST", `${chat}/messages`, {
        clientMessageId: randomUUID(),
        body: "Agree the review date.",
        askAi: false,
        model: { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" },
      });
      expect(turn.status).toBe(202);
      const session = "/api/v1/work-sessions";
      const input = {
        operationId: randomUUID(),
        source: { kind: "ai_chat", conversationId },
        deviceId,
        projectId,
        runtime: "claude-code",
        settings: { model: "sonnet", permissionMode: "default" },
        task: "Write a summary.",
        readerIds: [requester.userId, host.userId, teammate.userId, adminId],
      };
      const readReview = async () => {
        const response = await owner.request("POST", `${session}/launch-review`, {
          ...input,
          operationId: randomUUID(),
        });
        expect(response.status).toBe(200);
        const review = WorkLaunchReview.parse(response.body);
        for (const viewer of review.readers.filter((r) => !r.creator))
          expect(viewer.permissions).not.toContain(G.FILES_DOWNLOAD);
        return review;
      };
      const grants = (review: WorkLaunchReview) => review.readers.find((r) => r.creator)?.permissions;
      let review = await readReview();
      expect(grants(review)).not.toContain(G.FILES_DOWNLOAD);
      if (granted) {
        const exact = await grantSessionActions(admin, requester.userId, [G.FILES_DOWNLOAD], group.unitId);
        downloadRule = Id.parse(exact.get(G.FILES_DOWNLOAD));
        const refuse = await admin.request("POST", "/api/v1/permission-rules", {
          subjectKind: "user",
          subjectId: requester.userId,
          permission: G.FILES_DOWNLOAD,
          effect: "deny",
        });
        expect(refuse.status).toBe(200);
        expect(grants(await readReview())).not.toContain(G.FILES_DOWNLOAD);
        expect(
          (await admin.request("DELETE", `/api/v1/permission-rules/${Id.parse(refuse.body?.id)}`)).status,
        ).toBe(200);
        review = await readReview();
        expect(grants(review)).toContain(G.FILES_DOWNLOAD);
      }
      expect(review.tainted).toBe(true);
      return startReviewed(setup, review);
    });
  }
  beforeAll(async () => {
    fixture = await reviewedFixture(true);
  }, 180000);
  afterAll(async () => {
    await fixture?.f.close();
  });

  it("excludes sensitive settings and a different handoff even after the reviewed start", async () => {
    const { f } = fixture;
    const policy = await f.deps.core.db.withTenant(f.actor(), (tx) =>
      artifactStoragePolicy(tx, f.deps.core, f.sessionId),
    );
    expect(policy?.protectedStorage).toBe(true);
    expect(policy?.sensitive).toBe(false);
    for (const alteration of [
      sql`update app.work_sessions set settings='{"sensitive":true}'::jsonb where id=${f.sessionId}`,
      sql`update app.device_commands set payload=jsonb_set(payload,'{launchContext,conversationId}',to_jsonb(${randomUUID()}::text))
      where work_session_id=${f.sessionId} and kind='session.start'`,
    ]) {
      const marker = Error("Restore handoff");
      await expect(
        f.deps.core.db.withTenant(f.actor(), async (tx) => {
          expect((await tx.execute(alteration)).rowCount).toBe(1);
          expect(await artifactStoragePolicy(tx, f.deps.core, f.sessionId)).toBeNull();
          throw marker;
        }),
      ).rejects.toBe(marker);
    }
  });

  it("returns one reference to the original chat without a model turn, new rights or a second audience", async () => {
    const { f } = fixture;
    const bytes = Buffer.from("Reviewed summary.");
    const owner = f.owner.client;
    const snapshot = async (client = owner) =>
      AiChatSnapshot.parse((await client.request("GET", `/api/v1/ai-chats/${conversationId}`)).body);
    const effects = async () =>
      f.deps.core.db.withTenant(f.actor(), async (tx) => ({
        ...(
          await tx.execute(sql`select
      (select count(*)::int from app.ai_generations where conversation_id=${conversationId}) as generations,
      (select count(*)::int from app.ai_usage_records) as usage,
      (select count(*)::int from app.work_prompts where work_session_id=${f.sessionId}) as prompts,
      (select count(*)::int from app.session_artifact_shares where work_session_id=${f.sessionId} and state='active') as shares,
      (select count(*)::int from app.ai_chat_grants where conversation_id=${conversationId} and revoked_at is null) as grants
    `)
        ).rows[0],
      }));
    const launched = await snapshot();
    const file = await fixture.publish(bytes, [f.owner.userId]);
    const feed = await f.deps.core.realtime.replay(f.actor(), `user:${f.owner.userId}`, 0);
    expect(feed.events.filter((row) => row.type === "artifact.created").map((row) => row.data)).toEqual([
      { type: "artifact.created", sessionId: f.sessionId, artifactId: file.artifactId },
    ]);
    const item = await managerItem(file);
    const launch = launched.messages.find((m) => m.card?.workCard?.kind === "launch");
    if (!launch?.card?.workCard || !item?.aiOrigin) throw Error("Missing live AI launch");
    expect(item.aiOrigin).toEqual({
      conversationId,
      messageId: launch.id,
      generation: launch.card.workCard.generation,
    });
    expect(item.shares).toEqual([]);
    expect(item.canDownload).toBe(true);
    const input = request(file, { kind: "ai_origin" });
    const before = await effects();
    const history = await snapshot();
    expect(history.messages).toHaveLength(launched.messages.length);
    for (const permission of ["ai_chat.use", "channel.read"]) {
      const rule = await deny(permission);
      try {
        const guarded = await managerItem(file);
        expect(guarded?.artifactId).toBe(file.artifactId);
        expect(guarded).not.toHaveProperty("aiOrigin");
        expect((await post(file, input)).status).toBe(404);
      } finally {
        await f.revoke(rule);
      }
    }
    expect((await managerItem(file))?.aiOrigin).toEqual(item.aiOrigin);
    for (const extra of [
      { conversationId: randomUUID() },
      { messageId: launch.id },
      { generation: item.aiOrigin.generation },
    ])
      expect((await post(file, { ...input, destination: { kind: "ai_origin", ...extra } })).status).toBe(400);
    expect((await post(file, request(file, { kind: "channel", conversationId }))).status).toBe(404);
    expect((await post(file, input, f.collaborator.client)).status).toBe(404);
    const response = await post(file, input);
    expect(response.status).toBe(200);
    const receipt = PostArtifactResultResponse.parse(response.body);
    expect((await post(file, input)).body).toEqual(receipt);
    expect(await effects()).toEqual(before);
    const posted = await snapshot();
    expect(posted.running).toBeNull();
    expect(posted.queue).toEqual(history.queue);
    expect(posted.messages).toHaveLength(history.messages.length + 1);
    const result = posted.messages.find((m) => m.id === receipt.messageId);
    expect(result?.card?.workCard).toEqual({
      kind: "result",
      initiatorId: f.owner.userId,
      sessionId: f.sessionId,
      artifactId: file.artifactId,
      artifactVersion: file.version,
      generation: receipt.generation,
    });
    const audit = await f.deps.core.db.withTenant(f.actor(), async (tx) => {
      const [notice] = (
        await tx.execute(sql`select author_kind as "authorKind",author_id as "authorId",body,deleted_at as "deletedAt"
      from app.messages where id=${receipt.messageId} and conversation_id=${conversationId}`)
      ).rows;
      expect(notice).toEqual({
        authorKind: "system",
        authorId: null,
        body: "Work Zone update",
        deletedAt: null,
      });
      expect(
        isWorkCardNotice({
          authorKind: "system",
          authorId: null,
          body: String(notice?.body),
          deletedAt: null,
        }),
      ).toBe(true);
      return (
        await tx.execute(sql`select metadata from app.audit_events where resource_id=${receipt.messageId}
      and action='work_card.post' and actor_id=${f.owner.userId}`)
      ).rows;
    });
    expect(audit).toEqual([{ metadata: { conversationId, operationId: input.operationId } }]);
    for (const person of [f.collaborator, f.host, f.preview]) {
      const hidden = (await snapshot(person.client)).messages.find((m) => m.id === receipt.messageId);
      expect(hidden?.body).toBe("Work Zone update");
      expect(hidden?.card).toBeUndefined();
      expect((await link(file, receipt, person.client, "preview")).status).toBe(404);
      expect((await link(file, receipt, person.client)).status).toBe(404);
    }
    const url = await issue(file, receipt, owner);
    await redeem(url, owner, bytes);
    expect((await link(file, item.aiOrigin, owner)).status).toBe(400);
    expect(
      (await link(file, { generation: item.aiOrigin.generation, messageId: launch.id }, owner)).status,
    ).toBe(404);
    const lost = await deny("channel.read");
    try {
      await redeem(url, owner);
      expect((await post(file, input)).status).toBe(404);
      expect((await link(file, receipt, owner)).status).toBe(404);
    } finally {
      await f.revoke(lost);
    }
    const restored = await issue(file, receipt, owner);
    await redeem(restored, owner, bytes);
    await f.revoke(downloadRule);
    expect((await managerItem(file))?.canDownload).toBe(false);
    expect((await link(file, receipt, owner)).status).toBe(404);
    await redeem(restored, owner);
    await f.grant(f.owner.userId, [G.FILES_DOWNLOAD]);
    await redeem(restored, owner);
    const fresh = await issue(file, receipt, owner);
    await redeem(fresh, owner, bytes);
    await f.deps.core.db.withTenant(f.actor(), async (tx) => {
      expect(
        (await tx.execute(sql`update app.messages set body='',deleted_at=now() where id=${launch.id}`))
          .rowCount,
      ).toBe(1);
      expect(await artifactStoragePolicy(tx, f.deps.core, f.sessionId)).toBeNull();
    });
    expect(await managerItem(file)).toBeUndefined();
    expect((await post(file, input)).status).toBe(404);
    expect((await link(file, receipt, owner)).status).toBe(404);
    await redeem(fresh, owner);
    expect((await snapshot()).messages.find((m) => m.id === receipt.messageId)?.card).toBeUndefined();
  }, 30000);

  it("keeps a later download rule outside the original review ceiling", async () => {
    const prior = fixture;
    const priorConversation = conversationId;
    try {
      fixture = await reviewedFixture(false);
      const { f } = fixture;
      const file = await fixture.publish(Buffer.from("Reviewed without download."), [f.owner.userId]);
      const response = await post(file, request(file, { kind: "ai_origin" }));
      expect(response.status).toBe(200);
      const receipt = PostArtifactResultResponse.parse(response.body);
      expect((await managerItem(file))?.canDownload).toBe(false);
      await f.grant(f.owner.userId, [G.FILES_DOWNLOAD]);
      expect((await managerItem(file))?.canDownload).toBe(false);
      expect((await link(file, receipt, f.owner.client)).status).toBe(404);
      expect((await link(file, receipt, f.owner.client, "preview")).status).toBe(200);
    } finally {
      const current = fixture;
      fixture = prior;
      conversationId = priorConversation;
      if (current !== prior) await current.f.close();
    }
  }, 180000);
});
