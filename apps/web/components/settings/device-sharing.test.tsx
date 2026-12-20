import {
  PERMISSION_MODE_LABELS,
  PERMISSION_MODE_ORDER,
  WorkAdmissionList,
  type WorkAdmissionReview,
} from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { MODE_ITEMS, SHARE_DIALOG_DESCRIPTION } from "./device-sharing";

const deviceId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const teamId = crypto.randomUUID();
const review: WorkAdmissionReview = {
  deviceId,
  projectId,
  requestId: crypto.randomUUID(),
  requesterId: crypto.randomUUID(),
  revision: 2,
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  permissionMode: "default",
  runtime: "codex",
};
const grant = {
  deviceId,
  id: crypto.randomUUID(),
  revision: 3,
  keyGeneration: 4,
  runtime: "codex" as const,
  scope: { kind: "team" as const, teamId, projectId },
  maxMode: "default" as const,
};
afterEach(() => {
  vi.restoreAllMocks();
});

describe("host consent is separate from sharing", () => {
  it("device owner sees one pending project and zero prompt text", async () => {
    const { ReviewList } = await import("./device-host-consent");
    const untrusted = {
      ...review,
      title: "Hidden title",
      prompt: "Private instruction",
      sessionId: crypto.randomUUID(),
    };
    expect(WorkAdmissionList.safeParse({ requests: [untrusted] }).success).toBe(false);
    const html = renderToStaticMarkup(
      <ReviewList
        deviceId={deviceId}
        reviews={[
          untrusted,
          { ...review, requestId: crypto.randomUUID(), deviceId: crypto.randomUUID() },
          { ...review, requestId: crypto.randomUUID(), expiresAt: new Date(0).toISOString() },
        ]}
        projectName={() => "Launch notes"}
        requesterName={() => "Sam Lee"}
        busy={false}
        decide={() => {}}
      />,
    );
    expect(html.match(/Launch notes/g)).toHaveLength(1);
    for (const visible of ["Sam Lee", "Codex", "Ask first", review.expiresAt, "Approve once", "Decline"])
      expect(html).toContain(visible);
    for (const hidden of [untrusted.prompt, untrusted.title, untrusted.sessionId, review.requestId])
      expect(html).not.toContain(hidden);
  });
  it("admits controls only for the current owner, a usable device and one matching generation", async () => {
    const { canHost, validHostGrants } = await import("@/lib/work-host-queries");
    const device = { ownerUserId: "owner", viewerCan: ["device.use" as const], revokedAt: null };
    expect(canHost(device, "owner")).toBe(true);
    expect(canHost(device, "admin")).toBe(false);
    expect(canHost({ ...device, viewerCan: ["device.update"] }, "owner")).toBe(false);
    expect(canHost({ ...device, revokedAt: review.expiresAt }, "owner")).toBe(false);
    expect(validHostGrants(deviceId, { keyGeneration: 4, grants: [grant] })).toBe(true);
    expect(validHostGrants(deviceId, { keyGeneration: 5, grants: [grant] })).toBe(false);
    expect(validHostGrants(crypto.randomUUID(), { keyGeneration: 4, grants: [grant] })).toBe(false);
  });
  it("sends the observed revision for one decision and never reuses an expired request", async () => {
    const { hostChange } = await import("@/lib/work-host-queries");
    const post = vi.spyOn(api, "post").mockResolvedValue({ ok: true });
    for (const decision of ["accept", "reject"] as const) {
      await hostChange(deviceId, 4, { kind: "decide", request: review, decision });
      expect(post).toHaveBeenLastCalledWith(
        `/api/v1/work-admissions/${review.requestId}/decision`,
        expect.objectContaining({ body: { expectedRevision: 2, decision } }),
      );
    }
    await expect(
      hostChange(deviceId, 4, {
        kind: "decide",
        decision: "accept",
        request: { ...review, expiresAt: new Date(0).toISOString() },
      }),
    ).rejects.toThrow();
    await expect(
      hostChange(crypto.randomUUID(), 4, { kind: "decide", decision: "accept", request: review }),
    ).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(2);
  });
  it("issues a project or assigned team grant and revokes only that generation and revision, with no request deadline", async () => {
    const { hostChange } = await import("@/lib/work-host-queries");
    const post = vi.spyOn(api, "post").mockResolvedValue(grant);
    const del = vi.spyOn(api, "del").mockResolvedValue({ ok: true });
    for (const scope of [grant.scope, { kind: "project" as const, projectId }]) {
      const input = {
        scope,
        keyGeneration: 4,
        runtime: grant.runtime,
        maxMode: grant.maxMode,
        expectedRevision: 0 as const,
      };
      post.mockResolvedValueOnce({ ...grant, scope });
      await hostChange(deviceId, 4, { kind: "issue", input });
      expect(post).toHaveBeenLastCalledWith(
        `/api/v1/devices/${deviceId}/work-host-grants`,
        expect.objectContaining({ body: input }),
      );
      expect(post.mock.calls.at(-1)?.[1]?.body).not.toHaveProperty("expiresAt");
    }
    await expect(hostChange(deviceId, 5, { kind: "revoke", grant })).rejects.toThrow();
    await hostChange(deviceId, 4, { kind: "revoke", grant });
    expect(del).toHaveBeenCalledExactlyOnceWith(
      `/api/v1/devices/${deviceId}/work-host-grants/${grant.id}`,
      expect.objectContaining({ body: { expectedRevision: 3, keyGeneration: 4 } }),
    );
  });
});

/** Device sharing (07.22-11, D-11): the caps an owner picks use the same plain mode words as the composer. */
describe("device sharing mode words", () => {
  it("lists the caps in the contracts order with the plain names", () => {
    expect(MODE_ITEMS).toEqual(
      PERMISSION_MODE_ORDER.map((value) => ({ value, label: PERMISSION_MODE_LABELS[value] })),
    );
    expect(MODE_ITEMS.map((m) => m.label)).toEqual([
      "Ask first",
      "Edit without asking",
      "Automatic",
      "Full access",
      "Plan only",
    ]);
  });

  it("says a new grant starts on Ask first", () => {
    expect(SHARE_DIALOG_DESCRIPTION).toBe(
      "They start on Ask first. Raise their maximum mode from the list afterwards.",
    );
    expect(SHARE_DIALOG_DESCRIPTION).toContain(`They start on ${PERMISSION_MODE_LABELS.default}.`);
  });
});
