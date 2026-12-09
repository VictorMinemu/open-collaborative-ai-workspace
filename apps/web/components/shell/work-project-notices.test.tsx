import { EventTypes, type Member, type MemberList, type OrgUnit, type OrgUnitList } from "@ocw/contracts";
import type { TopicFrame } from "@ocw/realtime-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { orgKeys } from "@/lib/org-queries";
import { queryKeys } from "@/lib/queries";
import { noticeText, onWorkProjectFrame, WorkProjectNotices, workProjectHref } from "./work-project-notices";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => "/chat",
}));

/**
 * The lead notice (07.22 D-01, WZE-04): a lead hears, by name, when someone creates a project in a unit they lead, from
 * the durable `work_project.created` frame on their `user:` stream, and opens it (Archive lives on the project page).
 * The handler runs against a real QueryClient and a mocked `api`; names come only from what the viewer can read.
 */

const ME = "01a11635-d6e7-7c87-9f17-0000000000a1";
const ANA = "01a11635-d6e7-7c87-9f17-0000000000a2";
const MARKETING = "01a11635-d6e7-7c87-9f17-0000000000b1";
const SPRING = "01a11635-d6e7-7c87-9f17-0000000000b2";
const NOW = "2026-12-08T10:00:00.000Z";
const TOPIC = `user:${ME}`;

const toastMock = vi.mocked(toast);
const getMock = vi.mocked(api.get);

function unit(over: Partial<OrgUnit> & Pick<OrgUnit, "id" | "name">): OrgUnit {
  return {
    parentId: null,
    kind: "team",
    path: [over.id],
    memberCount: 1,
    leadCount: 1,
    viewerCan: ["unit.read"],
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

const marketing = unit({ id: MARKETING, name: "Marketing", viewerIsLead: true });
const spring = unit({
  id: SPRING,
  name: "Spring campaign",
  kind: "project",
  parentId: MARKETING,
  path: [MARKETING, SPRING],
});

const ana: Member = {
  userId: ANA,
  displayName: "Ana Ruiz",
  email: "ana@example.com",
  avatarUrl: null,
  role: "standard",
  status: "active",
  statusEmoji: null,
  statusText: null,
  joinedAt: NOW,
};

const unitList = (units: OrgUnit[]): OrgUnitList => ({ units, lastSeq: 1 });

function frame(seq: number, data: unknown, type: string = EventTypes.workProjectCreated): TopicFrame {
  return { op: "ev", topic: TOPIC, seq, type, data };
}

const created = { unitId: SPRING, parentId: MARKETING, actorId: ANA };

function client(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

beforeEach(() => {
  toastMock.mockReset();
  getMock.mockReset();
});

describe("noticeText (D-01)", () => {
  it("names the creator, the project and the team", () => {
    expect(noticeText({ creator: "Ana Ruiz", project: "Spring campaign", team: "Marketing" })).toBe(
      "Ana Ruiz created Spring campaign in Marketing",
    );
  });

  it("falls back to words, never an id, when a name is unknown", () => {
    expect(noticeText({ creator: null, project: undefined, team: "  " })).toBe(
      "Someone created a project in your team",
    );
    expect(noticeText({})).toBe("Someone created a project in your team");
  });

  it("opens the project page, where Archive lives", () => {
    expect(workProjectHref(SPRING)).toBe(`/work-zone/projects/${SPRING}`);
  });
});

describe("onWorkProjectFrame (T-07.22-23-01, T-07.22-23-02)", () => {
  it("shows one toast with Open from cached units and members", async () => {
    const qc = client();
    qc.setQueryData(orgKeys.units, unitList([marketing, spring]));
    qc.setQueryData<MemberList>(queryKeys.members, { members: [ana] });
    const open = vi.fn();
    await onWorkProjectFrame(qc, frame(4, created), new Set(), open);

    expect(getMock).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledTimes(1);
    const [message, opts] = toastMock.mock.calls[0] ?? [];
    expect(message).toBe("Ana Ruiz created Spring campaign in Marketing");
    expect(opts).toMatchObject({ id: `work-project-created-${SPRING}`, action: { label: "Open" } });
    const action = opts?.action;
    if (!action || typeof action !== "object" || !("onClick" in action)) throw new Error("no Open action");
    action.onClick({} as never);
    expect(open).toHaveBeenCalledWith(`/work-zone/projects/${SPRING}`);
  });

  it("shows each event once (dedupe by topic and seq)", async () => {
    const qc = client();
    qc.setQueryData(orgKeys.units, unitList([marketing, spring]));
    const seen = new Set<string>();
    await onWorkProjectFrame(qc, frame(4, created), seen, vi.fn());
    await onWorkProjectFrame(qc, frame(4, created), seen, vi.fn());
    expect(toastMock).toHaveBeenCalledTimes(1);
    await onWorkProjectFrame(qc, frame(5, created), seen, vi.fn());
    expect(toastMock).toHaveBeenCalledTimes(2);
  });

  it("ignores other events and payloads that fail WorkProjectCreatedEvent", async () => {
    const qc = client();
    qc.setQueryData(orgKeys.units, unitList([marketing, spring]));
    const seen = new Set<string>();
    await onWorkProjectFrame(qc, frame(1, created, EventTypes.unitsUpdated), seen, vi.fn());
    await onWorkProjectFrame(
      qc,
      frame(2, { unitId: "not-an-id", parentId: MARKETING, actorId: ANA }),
      seen,
      vi.fn(),
    );
    await onWorkProjectFrame(qc, frame(3, { unitId: SPRING }), seen, vi.fn());
    await onWorkProjectFrame(
      qc,
      { op: "eph", topic: TOPIC, type: EventTypes.workProjectCreated, data: created },
      seen,
      vi.fn(),
    );
    expect(toastMock).not.toHaveBeenCalled();
    // A refused payload never burns its seq: a valid replay of it would still show.
    expect(seen.size).toBe(0);
  });

  it("refetches units once when the project is not yet known, and finds the creator among its leads", async () => {
    const qc = client();
    qc.setQueryData(orgKeys.units, unitList([marketing]));
    const fresh = unitList([
      marketing,
      { ...spring, leadPreview: [{ userId: ANA, displayName: "Ana Ruiz", avatarUrl: null }] },
    ]);
    getMock.mockImplementation(async (path: string) => {
      if (path === "/api/v1/units") return fresh as never;
      throw new Error(`unexpected ${path}`);
    });
    await onWorkProjectFrame(qc, frame(7, created), new Set(), vi.fn());

    expect(getMock.mock.calls.filter(([p]) => p === "/api/v1/units")).toHaveLength(1);
    expect(toastMock.mock.calls[0]?.[0]).toBe("Ana Ruiz created Spring campaign in Marketing");
    expect(qc.getQueryData<OrgUnitList>(orgKeys.units)?.units.map((u) => u.id)).toContain(SPRING);
  });

  it("asks the members directory for an unknown creator, through the API that decides who may read it", async () => {
    const qc = client();
    qc.setQueryData(orgKeys.units, unitList([marketing, spring]));
    getMock.mockImplementation(async (path: string) => {
      if (path === "/api/v1/members") return { members: [ana] } as never;
      throw new Error(`unexpected ${path}`);
    });
    await onWorkProjectFrame(qc, frame(8, created), new Set(), vi.fn());
    expect(toastMock.mock.calls[0]?.[0]).toBe("Ana Ruiz created Spring campaign in Marketing");
  });

  it("uses the fallback words, never ids, when nothing can be read", async () => {
    const qc = client();
    getMock.mockRejectedValue(new Error("forbidden"));
    await onWorkProjectFrame(qc, frame(9, created), new Set(), vi.fn());
    const message = String(toastMock.mock.calls[0]?.[0]);
    expect(message).toBe("Someone created a project in your team");
    for (const id of [SPRING, MARKETING, ANA]) expect(message).not.toContain(id);
  });
});

describe("WorkProjectNotices", () => {
  it("renders nothing of its own (the toast is the UI)", () => {
    const out = renderToStaticMarkup(
      <QueryClientProvider client={client()}>
        <WorkProjectNotices />
      </QueryClientProvider>,
    );
    expect(out).toBe("");
  });
});
