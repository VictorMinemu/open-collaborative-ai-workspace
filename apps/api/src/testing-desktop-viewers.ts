import { randomUUID } from "node:crypto";
import {
  ApprovalDetail,
  ApprovalSummary,
  CreatePersonalBotResponse,
  Id,
  inspectionExample,
  MiniAppAccessView,
  MiniAppDetails,
  MiniAppDraft,
  MiniAppMount,
  MiniAppReview,
  MiniAppRpcReply,
  type MiniAppScope,
  SavedFile,
  sampleVisit,
} from "@ocw/contracts";
import { z } from "zod";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";
import { startTestStorage, uploadAttachment } from "./testing-storage";

// Used only by the local API and packaged desktop suites. Exercise the ordinary,
// distinct author and reviewer paths. Keep client state inside this fixture.
const account = z.object({ user: z.object({ id: Id }) });
const row = z.object({ id: Id });
const notes = "/api/v1/me/saved-files";
const apps = "/api/v1/mini-apps";
async function request(who: TestClient, method: string, path: string, body?: unknown) {
  const response = await who.request(method, path, body);
  if (response.status < 200 || response.status >= 300) throw new Error(`Fixture status ${response.status}`);
  return response.body;
}
async function seed(base: string, pdf: Buffer) {
  const admin = new TestClient(base);
  const member = new TestClient(base);
  const email = "inspector@example.test",
    password = randomUUID();
  const manager = account.parse(
    await request(admin, "POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Manager",
      orgName: "Inspections",
      email: "reviewer@example.test",
      password: randomUUID(),
    }),
  );
  const invite = row.parse(await request(admin, "POST", "/api/v1/invitations", { email, role: "standard" }));
  const { user } = account.parse(
    await request(member, "POST", `/api/v1/invitations/${invite.id}/accept`, { name: "Inspector", password }),
  );
  const personal = CreatePersonalBotResponse.parse(
    await request(member, "POST", "/api/v1/agents/personal", {}),
  );
  const html = SavedFile.parse(
    await request(member, "POST", notes, {
      kind: "new",
      name: "Review.html",
      folder: "",
      content: "<!doctype html><h1>Quarter review</h1>",
    }),
  );
  const dm = row.parse(
    await request(member, "POST", "/api/v1/dms", { participants: [{ kind: "user", id: manager.user.id }] }),
  );
  const attachmentId = await uploadAttachment(member, dm.id, {
    name: "Report.pdf",
    type: "application/pdf",
    bytes: pdf,
  });
  await request(member, "POST", `/api/v1/conversations/${dm.id}/messages`, {
    body: "Quarter report",
    attachmentIds: [attachmentId],
  });
  const report = SavedFile.parse(await request(member, "POST", notes, { attachmentId }));
  const publish = async (previous?: MiniAppScope) => {
    const source = previous
      ? inspectionExample.source.replace("Inspection visits", "Updated inspection visits")
      : inspectionExample.source;
    const draft = MiniAppDraft.parse(
      await request(member, "POST", `${apps}/drafts`, {
        requestId: randomUUID(),
        manifest: inspectionExample.manifest,
        source,
        ...(previous ? { base: previous } : {}),
      }),
    );
    const app = `${apps}/${draft.appId}`;
    const preview = MiniAppReview.parse(
      await request(member, "POST", `${app}/impact`, {
        kind: "release",
        versionId: draft.versionId,
        transforms: [],
      }),
    );
    const pending = MiniAppReview.parse(
      await request(member, "POST", `${app}/reviews`, { previewId: preview.previewId }),
    );
    const reviewed = MiniAppReview.parse(await request(admin, "GET", `${app}/reviews/${pending.previewId}`));
    if (!reviewed.canDecide || reviewed.digest !== pending.digest || !reviewed.approvalId)
      throw new Error("Missing independent review");
    const approval = `/api/v1/approvals/${reviewed.approvalId}`;
    const detail = ApprovalDetail.parse(await request(admin, "GET", approval));
    const result = ApprovalSummary.parse(
      await request(admin, "POST", `${approval}/decision`, {
        actionHash: detail.actionHash,
        outcome: "approved",
      }),
    );
    if (result.status !== "applied") throw new Error("Review did not apply");
    return MiniAppDetails.parse(await request(admin, "GET", app)).summary.scope;
  };
  const scope = await publish();
  const target = { kind: "person", id: user.id };
  const basePath = `${apps}/${scope.appId}`;
  const access = async (grant: boolean) => {
    const { summary, collections } = MiniAppDetails.parse(await request(admin, "GET", basePath));
    const rights = collections.map((c) => ({
      id: c.id,
      read: true,
      write: c.writable,
      export: false,
      recipient: c.recipient,
    }));
    const action = grant
      ? { kind: "grant", grant: { target, open: true, collections: rights } }
      : { kind: "revoke", target };
    const body = { scope: summary.scope, audienceRevision: summary.audienceRevision, action };
    const preview = MiniAppAccessView.parse(await request(admin, "POST", `${basePath}/access/preview`, body));
    const applied = MiniAppAccessView.parse(
      await request(admin, "POST", `${basePath}/access`, { ...body, preview: preview.preview }),
    );
    if (applied.audienceRevision !== preview.audienceRevision + 1) throw new Error("Access did not change");
  };
  await access(true);
  const { mountId, handle } = MiniAppMount.parse(
    await request(member, "POST", `${basePath}/mounts`, { scope }),
  );
  const ref = { scope, mountId, handle };
  try {
    const saved = MiniAppRpcReply.parse(
      await request(member, "POST", `${basePath}/rpc`, {
        ...ref,
        seq: 1,
        call: { op: "ocw.db.create", alias: "visits", values: { ...sampleVisit, site: "East warehouse" } },
        confirmation: { id: randomUUID(), issuedAt: new Date().toISOString() },
      }),
    );
    if (saved.result.kind !== "saved") throw new Error("Could not save visit");
  } finally {
    await request(member, "POST", `${basePath}/close`, ref);
  }
  return {
    email,
    password,
    scope,
    access,
    agentId: personal.agent.id,
    dmId: personal.dmId,
    htmlId: html.id,
    reportId: report.id,
    changeVersion: () => publish(scope),
    async reviseHtml() {
      await request(member, "PATCH", `${notes}/${html.id}`, {
        expectedVersion: html.version,
        content: "<!doctype html><h1>Updated review</h1>",
      });
    },
    async withdrawHtml() {
      await request(member, "DELETE", `${notes}/${html.id}`);
    },
  };
}

export async function startDesktopViewers(port: number) {
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) throw new Error("Expected a loopback port");
  const storage = await startTestStorage();
  let stack: TestStack;
  try {
    stack = await startTestStack({
      env: {
        ...storage.env,
        OCW_MODEL_PROVIDER: "mock",
        OCW_PUBLIC_API_URL: `http://127.0.0.1:${port}`,
        OCW_APP_VIEWER_ORIGIN: `http://viewer.localhost:${port}`,
        OCW_APP_PUBLIC_ORIGIN: `http://public.localhost:${port}`,
        OCW_FILE_PREVIEW_ORIGIN: `http://files.localhost:${port}`,
      },
    });
  } catch (error) {
    await storage.stop();
    throw error;
  }
  return {
    stack,
    seed: (pdf: Buffer) => seed(stack.baseUrl, pdf),
    async stop() {
      try {
        await stack.stop();
      } finally {
        await storage.stop();
      }
    },
  };
}
