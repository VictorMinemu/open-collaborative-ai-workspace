import { EventTypes, type WorkSession, type WorkSessionList } from "@ocw/contracts";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import {
  applySessionFrame,
  settleSessionOptions,
  useWorkSessions,
  workSessionsOptions,
  wzKeys,
} from "@/lib/workzone-queries";
import { buildWorkZoneSidebar } from "./model";
import { PersonalSection } from "./sections";
import { SettledSection } from "./settled-section";

type ApiModule = typeof import("@/lib/api");
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<ApiModule>()),
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => `/work-zone/${OPEN}`,
}));

/**
 * Settling the open session as the sidebar draws it: its row changes place while the API still decides, no older copy
 * of the list brings it back, and a refusal puts it back where it was.
 */

const OPEN = "01a11635-d6e7-7c87-9f17-0000000000c1";
const OTHER = "01a11635-d6e7-7c87-9f17-0000000000c2";
const VIEWER = "01a11635-d6e7-7c87-9f17-0000000000a1";
const REPO = "01a11635-d6e7-7c87-9f17-0000000000b1";
const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const SETTLED = "2026-10-27T12:00:01.000Z";

const session = (id: string, over: Partial<WorkSession> = {}): WorkSession => ({
  id,
  conversationId: id,
  projectId: REPO,
  projectName: "scratch",
  deviceId: "01a11635-d6e7-7c87-9f17-0000000000d1",
  deviceName: "Ana's MacBook",
  deviceOnline: true,
  runtime: "claude-code",
  model: null,
  permissionMode: "default",
  worktree: false,
  branch: null,
  status: "idle",
  title: id === OPEN ? "Open one" : "Other one",
  titleSource: "user",
  createdBy: VIEWER,
  createdByName: "Ana",
  queuedCount: 0,
  pendingApprovals: 0,
  lastError: null,
  settings: { requested: {}, effective: null, pending: false },
  fullAccess: false,
  runningSince: null,
  diffStat: null,
  createdAt: "2026-10-27T10:00:00.000Z",
  updatedAt: "2026-10-27T11:00:00.000Z",
  canRename: true,
  ...over,
});

const post = vi.mocked(api.post);
const get = vi.mocked(api.get);
let qc: QueryClient;
let answer: { resolve: (s: WorkSession) => void; reject: (e: unknown) => void };

function Sidebar() {
  const { data = [] } = useWorkSessions();
  const model = buildWorkZoneSidebar({
    sessions: data,
    index: { teamProjects: [], personalRepos: [], viewerCan: { create: false } },
    viewerId: VIEWER,
    now: NOW,
    openSessionId: OPEN,
    openProjectId: null,
    collapsed: new Set(),
    expanded: new Set(),
  });
  const ctx = {
    now: NOW,
    viewerId: VIEWER,
    openSessionId: OPEN,
    onToggle: () => undefined,
    onExpand: () => undefined,
  };
  return (
    <>
      {model.personal ? <PersonalSection personal={model.personal} ctx={ctx} /> : null}
      <hr />
      <SettledSection model={model.settled} {...ctx} />
    </>
  );
}

/** The titles under the repository, then the ones under Settled. */
function drawn(): string[][] {
  const out = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <Sidebar />
    </QueryClientProvider>,
  );
  return out
    .split("<hr/>")
    .map((part) => [...part.matchAll(/data-testid="row-title" title="([^"]*)"/g)].map((m) => m[1] ?? ""));
}

const settle = (settled: boolean) =>
  qc
    .getMutationCache()
    .build(qc, settleSessionOptions(qc, OPEN))
    .execute(settled)
    .catch((e: unknown) => e);
const seed = (...sessions: WorkSession[]) => qc.setQueryData<WorkSessionList>(wzKeys.sessions, { sessions });
const ACTIVE = [["Open one", "Other one"], []];
const AWAY = [["Other one"], ["Open one"]];

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  post.mockReset();
  get.mockReset();
  post.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        answer = { resolve, reject };
      }),
  );
  seed(session(OPEN), session(OTHER, { updatedAt: "2026-10-27T10:30:00.000Z" }));
});

describe("settling the open session", () => {
  it("leaves its group before the API answers, and stays away once it did", async () => {
    expect(drawn()).toEqual(ACTIVE);
    const done = settle(true);
    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    expect(drawn()).toEqual(AWAY);
    answer.resolve(session(OPEN, { settledAt: SETTLED, updatedAt: SETTLED }));
    await done;
    expect(drawn()).toEqual(AWAY);
  });

  it("no older list or frame brings it back, before or after the answer", async () => {
    const stale = session(OPEN, { title: "Open one", updatedAt: "2026-10-27T11:30:00.000Z" });
    const frame = () =>
      qc.setQueryData<WorkSessionList>(wzKeys.sessions, (old) =>
        applySessionFrame(old, { type: EventTypes.workSessionUpdated, data: stale }),
      );
    // The sidebar is mounted, and one read of the list left before the settle and is still on its way.
    let late: (list: WorkSessionList) => void = () => undefined;
    get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          late = resolve;
        }),
    );
    const unsubscribe = new QueryObserver(qc, workSessionsOptions(qc)).subscribe(() => undefined);
    const reading = qc.refetchQueries({ queryKey: wzKeys.sessions });
    const done = settle(true);
    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    frame();
    expect(drawn()).toEqual(AWAY);
    const settled = session(OPEN, { settledAt: SETTLED, updatedAt: SETTLED });
    get.mockResolvedValue({ sessions: [settled, session(OTHER)] });
    answer.resolve(settled);
    await done;
    frame();
    late({ sessions: [stale, session(OTHER)] });
    await reading;
    await vi.waitFor(() => expect(qc.isFetching()).toBe(0));
    expect(drawn()).toEqual(AWAY);
    unsubscribe();
  });

  it("a refusal puts the row back in its place", async () => {
    const done = settle(true);
    await vi.waitFor(() => expect(post).toHaveBeenCalled());
    expect(drawn()).toEqual(AWAY);
    answer.reject(new ApiRequestError(403, "forbidden", "You can't settle this session"));
    await done;
    expect(drawn()).toEqual(ACTIVE);
  });

  it("moving it back to active is as immediate, however old it is; the last press wins", async () => {
    seed(
      session(OPEN, { settledAt: "2026-10-20T10:00:00.000Z", updatedAt: "2026-10-20T10:00:00.000Z" }),
      session(OTHER, { updatedAt: "2026-10-27T10:30:00.000Z" }),
    );
    expect(drawn()).toEqual(AWAY);
    const back = settle(false);
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(drawn()).toEqual(ACTIVE);
    const { resolve } = answer;
    const again = settle(true);
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(drawn()).toEqual(AWAY);
    resolve(session(OPEN, { settledAt: null, updatedAt: SETTLED }));
    await back;
    expect(drawn()).toEqual(AWAY);
    answer.resolve(
      session(OPEN, { settledAt: "2026-10-27T12:00:02.000Z", updatedAt: "2026-10-27T12:00:02.000Z" }),
    );
    await again;
    expect(drawn()).toEqual(AWAY);
  });
});
