import { randomUUID } from "node:crypto";
import {
  type CreateWorkSessionRequest,
  StartFromReview,
  WorkLaunchReview,
  type WorkLaunchReviewRequest,
  type WorkLaunchSource,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/panel-dialog";
import { api } from "@/lib/api";
import { permissionKeys } from "@/lib/permissions";
import { queryKeys } from "@/lib/queries";
import { LaunchIntent } from "@/lib/work-launch";
import { runtimeCardState, startFromDraft, useChatLaunch } from "./new-session-dialog";

const viewerId = randomUUID(),
  hostId = randomUUID(),
  conversationId = randomUUID(),
  threadRootId = randomUUID();
const place = {
  projectId: randomUUID(),
  deviceId: randomUUID(),
  viewerId,
  hostId,
  runtime: "claude-code",
  settings: { model: "sonnet", permissionMode: "default" },
  task: "Review the release",
  extraReaders: [hostId],
  projectName: "Customer portal",
  deviceName: "Shared host",
} as const;
const channel = { kind: "channel", conversationId } as const;
const thread = { kind: "thread", conversationId, threadRootId } as const;
const reviewFor = (draft: WorkLaunchReviewRequest) =>
  WorkLaunchReview.parse({
    source: draft.source,
    operationId: draft.operationId,
    projectId: draft.projectId,
    deviceId: draft.deviceId,
    runtime: draft.runtime,
    task: draft.task,
    reviewId: randomUUID(),
    revision: 1,
    fingerprint: "a".repeat(64),
    expiresAt: new Date(Date.now() + 300000).toISOString(),
    settings: { ...draft.settings, contextWindow: null, fastMode: false, effort: null },
    readers: [
      {
        userId: viewerId,
        displayName: "Sam Lee",
        creator: true,
        host: false,
        reason: "owner",
        administrator: true,
        sourceAccess: null,
        template: "owner",
        permissions: ["work_session.read", "work_session.prompt"],
      },
      {
        userId: hostId,
        displayName: "Sam Lee",
        creator: false,
        host: true,
        administrator: false,
        reason: "device_owner",
        sourceAccess: null,
        template: "viewer",
        permissions: ["work_session.read"],
      },
    ],
    adminAccess: true,
    requiresHostConsent: true,
    tainted: false,
    summary: null,
    attribution: [],
    omitted: [],
  });
function draft(source: WorkLaunchSource): WorkLaunchReviewRequest {
  return {
    source,
    operationId: randomUUID(),
    projectId: place.projectId,
    deviceId: place.deviceId,
    runtime: place.runtime,
    settings: place.settings,
    task: place.task,
    readerIds: [viewerId, hostId],
  };
}
afterEach(() => vi.restoreAllMocks());

it("consumes only a confirmed review through startFromDraft without re-sending the prompt or files", async () => {
  const { operationId, reviewId, revision, fingerprint } = reviewFor(draft(thread));
  const start = StartFromReview.parse({
    operationId,
    origin: { operationId, reviewId, revision, fingerprint, confirmed: true },
  });
  const id = randomUUID();
  const create = vi.fn(async (_: CreateWorkSessionRequest) => ({ id, conversationId: randomUUID() }));
  const deps = { create, upload: vi.fn(), prompt: vi.fn() };
  expect(await startFromDraft(start, [], deps)).toEqual({ sessionId: id, restored: false });
  expect(create).toHaveBeenCalledWith(start);
  await expect(startFromDraft(start, [new File(["private"], "a.txt")], deps)).rejects.toThrow();
  expect(create).toHaveBeenCalledTimes(1);
  expect(deps.upload).not.toHaveBeenCalled();
  expect(deps.prompt).not.toHaveBeenCalled();
});

it.each([channel, thread])(
  "reviews the exact $kind and cannot retarget confirmation after a host change",
  async (source) => {
    const post = vi
      .spyOn(api, "post")
      .mockImplementation(async (_url, opts) => reviewFor(opts?.body as WorkLaunchReviewRequest));
    const intent = new LaunchIntent(source);
    const [review, duplicate] = await Promise.all([intent.review(place), intent.review(place)]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(duplicate).toBe(review);
    expect(post).toHaveBeenCalledWith(
      "/api/v1/work-sessions/launch-review",
      expect.objectContaining({
        body: { ...draft(source), operationId: review.operationId },
        schema: WorkLaunchReview,
      }),
    );
    expect(intent.confirm(place, review)).toEqual({
      operationId: review.operationId,
      origin: {
        operationId: review.operationId,
        reviewId: review.reviewId,
        revision: 1,
        fingerprint: review.fingerprint,
        confirmed: true,
      },
    });
    expect(() => intent.confirm({ ...place, deviceId: randomUUID() }, review)).toThrow();
    expect(() => intent.confirm({ ...place, projectId: randomUUID() }, review)).toThrow();
    expect(() => intent.confirm({ ...place, task: "Different work" }, review)).toThrow();
    const changed = await intent.review({ ...place, task: "Different work" });
    expect(changed.operationId).not.toBe(review.operationId);
    expect(() => intent.confirm(place, review)).toThrow();
    intent.discard();
    expect(() => intent.confirm({ ...place, task: "Different work" }, changed)).toThrow();
  },
);

it("returns focus once to the mounted prompt when leaving review, never to the detached input", async () => {
  const { restoreDraftPrompt } = await import("./new-session-dialog");
  const restore = { current: true };
  const focus = vi.fn();
  restoreDraftPrompt(restore, null);
  restoreDraftPrompt(restore, { isConnected: false, focus });
  expect(focus).not.toHaveBeenCalled();
  expect(restore.current).toBe(true);
  const prompt = { isConnected: true, focus };
  restoreDraftPrompt(restore, prompt);
  expect(focus).toHaveBeenCalledTimes(1);
  expect(restore.current).toBe(false);
  restoreDraftPrompt(restore, prompt);
  expect(focus).toHaveBeenCalledTimes(1);
});

it("shows a readable, keyboard-ordered consent step with host, root, readers and task", async () => {
  const { LaunchReviewPanel } = await import("./chat-launch");
  const review = reviewFor(draft(thread));
  const html = renderToStaticMarkup(
    <Dialog>
      <LaunchReviewPanel
        review={review}
        label="#releases"
        choice={place}
        busy={false}
        problem={null}
        back={() => {}}
        confirm={() => {}}
      />
    </Dialog>,
  );
  for (const word of [
    "#releases",
    "Thread",
    "Customer portal",
    "Shared host",
    "Claude Code",
    "sonnet",
    "Sam Lee",
    "Device owner",
    "Sam Lee",
    "Review the release",
    "Expires",
    "Create Work Zone",
  ])
    expect(html).toContain(word);
  expect(html.indexOf("Review the release")).toBeLessThan(html.indexOf("Create Work Zone"));
  expect(html).toContain('type="checkbox"');
  expect(html).toMatch(/<button[^>]*disabled[^>]*>[^<]*Create Work Zone/);
  expect(html).not.toContain(review.fingerprint);
});
it("uses the picker's readiness for chat when a workspace account replaces the device login", async () => {
  const { launchTargetProblem } = await import("./chat-launch");
  const folder = { id: place.projectId, deviceId: place.deviceId, deviceOnline: true, available: true };
  const host = { id: place.deviceId, status: "online", revokedAt: null } as const;
  const info = { id: place.runtime, version: "2.1.200", installed: true, loggedIn: false };
  const pool = runtimeCardState(info, "supported", "", { source: "pool", strategy: "failover", ready: 1 });
  expect(pool.ready).toBe(true);
  expect(launchTargetProblem(place.projectId, folder, host, pool)).toBeNull();
  for (const loggedIn of [false, true]) {
    const unavailable = runtimeCardState({ ...info, loggedIn }, "supported", "", {
      source: "none",
      resetsAt: null,
    });
    expect(unavailable.ready).toBe(false);
    expect(unavailable.note).toBe(loggedIn ? "No pool account is ready" : "Not signed in on this device");
    expect(launchTargetProblem(place.projectId, folder, host, unavailable)).toBe(unavailable.note);
  }
});

it("requires a live selection instead of silently choosing an available alternative", async () => {
  const { launchTargetProblem } = await import("./chat-launch");
  const folder = { id: place.projectId, deviceId: place.deviceId, deviceOnline: true, available: true };
  const host = { id: place.deviceId, status: "online", revokedAt: null } as const;
  const ready = { ready: true, note: null, tone: "muted" } as const;
  expect(launchTargetProblem(place.projectId, folder, host, ready)).toBeNull();
  for (const error of [
    launchTargetProblem(place.projectId, null, host, ready),
    launchTargetProblem(place.projectId, { ...folder, id: randomUUID() }, host, ready),
    launchTargetProblem(place.projectId, folder, { ...host, id: randomUUID() }, ready),
    launchTargetProblem(place.projectId, folder, { ...host, status: "offline" }, ready),
    launchTargetProblem(place.projectId, folder, { ...host, revokedAt: new Date().toISOString() }, ready),
    launchTargetProblem(place.projectId, folder, host, { ...ready, ready: false }),
    launchTargetProblem(place.projectId, folder, host, ready, randomUUID()),
    launchTargetProblem(place.projectId, { ...folder, teamProjectHidden: true }, host, ready),
    launchTargetProblem(place.projectId, { ...folder, deviceOnline: false }, host, ready),
  ])
    expect(error).toBeTruthy();
});

it("separates AI contributors, destination permissions and excluded readers with similar names", async () => {
  const { LaunchReviewPanel } = await import("./chat-launch");
  const original = reviewFor(draft(channel));
  const omitted = randomUUID();
  const reviewed = WorkLaunchReview.parse({
    ...original,
    source: { kind: "ai_chat", conversationId },
    summary: "Proposed summary.",
    tainted: true,
    attribution: [
      { messageId: randomUUID(), author: { kind: "user", userId: omitted }, revision: "b".repeat(64) },
      { messageId: randomUUID(), author: { kind: "assistant" }, revision: "b".repeat(64) },
    ],
    readers: original.readers.map((p) => ({ ...p, sourceAccess: p.creator ? "owner" : "view" })),
    omitted: [{ userId: omitted, displayName: "Sam Lee", access: "chat" }],
  });
  const html = renderToStaticMarkup(
    <Dialog>
      <LaunchReviewPanel
        label="Release plan"
        review={reviewed}
        choice={place}
        busy={false}
        problem={null}
        back={() => {}}
        confirm={() => {}}
        edit={() => {}}
        refresh={() => {}}
      />
    </Dialog>,
  );
  for (const term of [
    "AI chat",
    "Release plan",
    "<textarea",
    "Proposed summary.",
    "4000",
    "attachments",
    "links",
    "Assistant",
    "Not included",
    "Review changes",
    "Read session",
    "Send prompts",
    "Device owner",
    "Administrator",
    "Source",
    "Destination",
    viewerId.slice(0, 8),
    hostId.slice(0, 8),
    omitted.slice(0, 8),
    "confirm this summary",
  ])
    expect(html).toContain(term);
  expect(html.indexOf("<textarea")).toBeLessThan(html.indexOf('type="checkbox"'));
  expect(html).not.toContain(reviewed.fingerprint);
  expect(html).not.toContain(reviewed.attribution[0]!.revision);
});

it.each([channel, thread, { kind: "ai_chat", conversationId } as const])(
  "offers the $kind launch only with the current viewer and source",
  (source) => {
    const client = new QueryClient();
    const render = (current: WorkLaunchSource | null) => {
      function Entry() {
        const { enabled, dialog } = useChatLaunch(current, "Release");
        return (
          <span>
            {enabled ? "allowed" : "unavailable"}
            {dialog}
          </span>
        );
      }
      return renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <Entry />
        </QueryClientProvider>,
      );
    };
    expect(render(source)).toContain("unavailable");
    client.setQueryData(queryKeys.me, {
      organization: { id: randomUUID() },
      user: { id: viewerId },
      sessionId: randomUUID(),
    });
    client.setQueryData(permissionKeys.mine, { permissions: [] });
    expect(render(source)).toContain("unavailable");
    client.setQueryData(permissionKeys.mine, { permissions: ["work_session.create"] });
    expect(render(source)).toContain("allowed");
    expect(render(null)).toContain("unavailable");
    client.clear();
    expect(render(source)).toContain("unavailable");
  },
);
it("keeps the expired review unavailable and the reason readable", async () => {
  const { LaunchReviewPanel } = await import("./chat-launch");
  const original = reviewFor(draft(channel));
  const html = renderToStaticMarkup(
    <Dialog>
      <LaunchReviewPanel
        choice={place}
        label="#release"
        review={{ ...original, expiresAt: new Date(Date.now() - 1000).toISOString() }}
        busy={false}
        problem={null}
        back={() => {}}
        confirm={() => {}}
      />
    </Dialog>,
  );
  expect(html).toContain("This review expired");
  expect(html).toContain('role="alert"');
  expect(html).toMatch(/<input[^>]*disabled/);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>[^<]*Create Work Zone/);
});
