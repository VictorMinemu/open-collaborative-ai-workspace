import type { SkillDetailView, SkillListGroup, SkillRowView } from "@ocw/contracts";
import { MutationObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SkillRoute from "@/app/(app)/skills/[skillId]/page";
import BuiltinRoute from "@/app/(app)/skills/builtin/[name]/page";
import ImportRoute from "@/app/(app)/skills/import/page";
import NewSkillRoute from "@/app/(app)/skills/new/page";
import SkillsRoute from "@/app/(app)/skills/page";
import type * as ApiModule from "@/lib/api";
import { ApiRequestError, api } from "@/lib/api";
import type * as OrgQueriesModule from "@/lib/org-queries";
import type * as QueriesModule from "@/lib/queries";
import type * as SkillsQueriesModule from "@/lib/skills-queries";
import {
  installMutationOptions,
  runZipImport,
  skillQueryKeys,
  uninstallMutationOptions,
} from "@/lib/skills-queries";
import type * as TextFileAdapterModule from "@/lib/text-file-adapter";
import type * as MarkSkillReviewedDialogModule from "./mark-skill-reviewed-dialog";
import type * as NewFileDialogModule from "./new-file-dialog";
import type * as SkillHeaderModule from "./skill-header";
import type * as SkillListModule from "./skill-list";
import type * as SkillPageModule from "./skill-page";
import type * as SkillStripsModule from "./skill-strips";
import type * as SkillsContainersModule from "./skills-containers";
import {
  ImportSkillsContainer,
  NewSkillContainer,
  SkillPageContainer,
  type SkillPageDialog,
  SkillsSectionContainer,
  skillPageState,
  skillsListState,
} from "./skills-containers";

/**
 * Plan 33 Task 1 (07.27 D-15, D-16, D-17, D-62; UI-SPEC Routes, CD-1, CD-10, U-5): the five `/skills` routes behind
 * the Skills module, the validated URL state, and one-tap Install with Undo. Rendered to static markup in node (the web
 * project's component tests); recorded components keep their props so a test runs what a press runs.
 */

type Props = Record<string, unknown>;

const h = vi.hoisted(() => ({
  /** `null` while `/me/permissions` loads. */
  permissions: ["skill.use"] as string[] | null,
  search: "",
  /** Replace the containers with markers (the route tests). */
  markers: false,
  lists: new Map<string, unknown>(),
  skillList: null as Record<string, unknown> | null,
  mutations: {} as Record<string, { mutate: ReturnType<typeof vi.fn>; isPending: boolean }>,
  mutationsFor: [] as Array<string | null>,
  replace: vi.fn(),
  push: vi.fn(),
  /** Query hook answers by name (Task 3). */
  data: {} as Record<string, unknown>,
  /** Arguments the hooks were called with. */
  args: {} as Record<string, unknown[]>,
  /** Recorded component props by name (the last render). */
  props: {} as Record<string, Record<string, unknown>>,
  /** The working copy's and the import's acts. */
  wc: {} as Record<string, { mutate: ReturnType<typeof vi.fn>; isPending: boolean; error: unknown }>,
  lineCounts: new Map<string, { added: number; removed: number }>(),
  importActs: {} as Record<string, { mutate: ReturnType<typeof vi.fn>; isPending: boolean }>,
  recorder:
    (name: string, body?: (props: Record<string, unknown>) => unknown) =>
    (props: Record<string, unknown>) => {
      h.props[name] = props;
      return (body ? body(props) : null) as never;
    },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: h.replace, prefetch: vi.fn() }),
  usePathname: () => "/skills",
  useSearchParams: () => new URLSearchParams(h.search),
}));
vi.mock("@/lib/permissions", () => ({
  usePermissions: () => ({
    data: h.permissions === null ? undefined : { permissions: h.permissions },
    isError: false,
    errorUpdateCount: 0,
  }),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/skills-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof SkillsQueriesModule>();
  const fake = () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(async () => undefined),
    reset: vi.fn(),
    isPending: false,
    error: null,
    variables: undefined,
  });
  const q = (key: string) => ({
    data: h.data[key],
    isPending: h.data[key] === undefined,
    isError: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
  });
  const acts = (store: Record<string, unknown>) =>
    new Proxy(store, {
      get: (target, key: string) => {
        target[key] ??= fake();
        return target[key];
      },
    });
  const record =
    <A extends unknown[], R>(name: string, fn: (...a: A) => R) =>
    (...a: A) => {
      h.args[name] = a;
      return fn(...a);
    };
  return {
    ...actual,
    useSkill: record("useSkill", () => q("detail")),
    useSkillVersions: () => q("versions"),
    useSkillFiles: record("useSkillFiles", () => q("files")),
    useSkillFile: record("useSkillFile", () => q("file")),
    useSkillAccess: () => q("access"),
    useSkillUsage: () => q("usage"),
    useSkillDiff: () => q("diff"),
    useSkillPageReview: record("useSkillPageReview", () => q("review")),
    useSkillDraftPrefill: record("useSkillDraftPrefill", () => q("draft")),
    useSkillRuleImpact: (...a: unknown[]) => {
      h.args.useSkillRuleImpact = [...(h.args.useSkillRuleImpact ?? []), a];
      return q("impact");
    },
    useSkillImportsToday: () => q("today"),
    useSkillImportView: record("useSkillImportView", () => q("import")),
    useSkillImport: () => acts(h.importActs),
    useWorkingCopy: record("useWorkingCopy", () => Object.assign(acts(h.wc), q("working"))),
    useWorkingLineCounts: record("useWorkingLineCounts", () => h.lineCounts),
    useLoadDraft: (skillId: string | null, draftId: string | null, enabled: boolean, load: () => void) => {
      h.args.useLoadDraft = [skillId, draftId, enabled];
      if (enabled && skillId && draftId) load();
    },
    skillFileSource: (input: { file: { path: string } }) => ({
      item: { name: input.file.path.split("/").pop(), host: "skill" },
      readBytes: vi.fn(),
    }),
    useSkills: ({ tab }: { tab: string }) => {
      const data = h.lists.get(tab) as { groups: SkillListGroup[] } | undefined;
      return {
        data,
        groups: data?.groups ?? [],
        isPending: !data,
        isError: false,
        isFetching: false,
        refetch: vi.fn(),
        showMore: vi.fn(),
        loadingMore: null,
      };
    },
    useSkillMutations: (skillId: string | null) => {
      h.mutationsFor.push(skillId);
      return new Proxy(h.mutations, {
        get: (target, key: string) => {
          target[key] ??= fake() as unknown as (typeof h.mutations)[string];
          return target[key];
        },
      });
    },
  };
});
vi.mock("./skill-list", async (importOriginal) => {
  const actual = await importOriginal<typeof SkillListModule>();
  return {
    ...actual,
    SkillList: (props: Props) => {
      h.skillList = props;
      return createElement("div", { "data-testid": "skill-list" });
    },
  };
});
vi.mock("@/lib/text-file-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof TextFileAdapterModule>();
  return {
    ...actual,
    skillFileAdapter: (input: Record<string, unknown>) => ({ adapter: "skill", ...input }),
  };
});
vi.mock("@/lib/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof QueriesModule>();
  return {
    ...actual,
    useMe: () => ({ data: h.data.me }),
    useMembers: () => ({ data: h.data.members, isPending: false }),
  };
});
vi.mock("@/lib/org-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof OrgQueriesModule>();
  return { ...actual, useUnits: () => ({ data: h.data.units, isPending: false }) };
});
vi.mock("./skill-page", async (importOriginal) => {
  const actual = await importOriginal<typeof SkillPageModule>();
  const { createElement: el, Fragment } = await import("react");
  return {
    ...actual,
    SkillPage: (props: Parameters<typeof actual.SkillPage>[0]) =>
      props.state === "ready"
        ? h.recorder("SkillPage", (p) =>
            el(Fragment, null, p.header as ReactNode, p.strips as ReactNode, p.children as ReactNode),
          )(props as never)
        : actual.SkillPage(props),
  };
});
vi.mock("./skill-header", async (importOriginal) => ({
  ...(await importOriginal<typeof SkillHeaderModule>()),
  SkillHeader: h.recorder("SkillHeader"),
  stateControlOf: () => ({}),
}));
vi.mock("./skill-strips", async (importOriginal) => ({
  ...(await importOriginal<typeof SkillStripsModule>()),
  SkillStrips: h.recorder("SkillStrips"),
  stripsOf: () => ({}),
}));
vi.mock("./skill-facts", () => ({ factsOf: () => [] }));
vi.mock("./overview-tab", () => ({ OverviewTab: h.recorder("OverviewTab") }));
vi.mock("./usage-tab", () => ({ UsageTab: h.recorder("UsageTab") }));
vi.mock("./files-tab", async () => {
  const { createElement: el, Fragment } = await import("react");
  return {
    FilesTab: h.recorder("FilesTab", (p) =>
      el(
        Fragment,
        null,
        p.toolbarActions as ReactNode,
        p.selectedPath ? (p.renderViewer as (path: string) => ReactNode)(p.selectedPath as string) : null,
        p.footer as ReactNode,
      ),
    ),
  };
});
vi.mock("@/components/files/file-viewer", () => ({ FileViewer: h.recorder("FileViewer") }));
vi.mock("./changes-bar", () => ({
  ChangesBar: h.recorder("ChangesBar"),
  DiscardChangesDialog: h.recorder("DiscardChangesDialog"),
}));
vi.mock("./save-version-dialog", () => ({ SaveVersionDialog: h.recorder("SaveVersionDialog") }));
vi.mock("./new-file-dialog", async (importOriginal) => ({
  ...(await importOriginal<typeof NewFileDialogModule>()),
  NewFileDialog: h.recorder("NewFileDialog"),
  UploadFileButton: h.recorder("UploadFileButton"),
}));
vi.mock("./skill-review-sheet", () => ({ SkillReviewSheet: h.recorder("SkillReviewSheet") }));
vi.mock("./access-tab", () => ({ AccessTab: h.recorder("AccessTab") }));
vi.mock("./share-dialog", () => ({ ShareDialog: h.recorder("ShareDialog") }));
vi.mock("./require-dialog", () => ({ RequireDialog: h.recorder("RequireDialog") }));
vi.mock("./publish-dialog", () => ({ PublishDialog: h.recorder("PublishDialog") }));
vi.mock("./archive-dialog", () => ({
  ArchiveDialog: h.recorder("ArchiveDialog"),
  SkillConfirmDialog: h.recorder("SkillConfirmDialog"),
}));
vi.mock("./delete-skill-dialog", () => ({ DeleteSkillDialog: h.recorder("DeleteSkillDialog") }));
vi.mock("./mark-skill-reviewed-dialog", async (importOriginal) => ({
  ...(await importOriginal<typeof MarkSkillReviewedDialogModule>()),
  MarkSkillReviewedDialog: h.recorder("MarkSkillReviewedDialog"),
}));
vi.mock("./stop-requiring-dialog", () => ({ StopRequiringDialog: h.recorder("StopRequiringDialog") }));
vi.mock("./new-skill-page", () => ({ NewSkillPage: h.recorder("NewSkillPage") }));
vi.mock("./import-skills-page", () => ({
  ImportSkillsPage: h.recorder("ImportSkillsPage", (p) => p.children),
}));
vi.mock("./import-skills-preview", () => ({ ImportSkillsPreview: h.recorder("ImportSkillsPreview") }));
vi.mock("./import-skills-result", () => ({ ImportSkillsResult: h.recorder("ImportSkillsResult") }));
vi.mock("@/components/skills/skills-containers", async (importOriginal) => {
  const actual = await importOriginal<typeof SkillsContainersModule>();
  const marker =
    <P extends object>(name: string, Real: (props: P) => ReactNode) =>
    (props: P) =>
      h.markers
        ? createElement("div", { "data-testid": `marker-${name}`, "data-props": JSON.stringify(props) })
        : createElement(Real as (p: P) => ReactElement, props);
  return {
    ...actual,
    SkillsSectionContainer: marker("section", actual.SkillsSectionContainer),
    NewSkillContainer: marker("new", actual.NewSkillContainer),
    ImportSkillsContainer: marker("import", actual.ImportSkillsContainer),
    SkillPageContainer: marker("skill", actual.SkillPageContainer),
    BuiltinSkillContainer: marker("builtin", actual.BuiltinSkillContainer),
  };
});

const SKILL = "5b0c9c56-2f6e-4a8e-9d1b-1f2e3d4c5b6a";
const OTHER = "6c1d0d67-3a7f-4b9f-8e2c-2a3f4e5d6c7b";
const REVIEW = "7d2e1e78-4b8a-4cad-9f3d-3b4a5f6e7d8c";
const OWNER = "8e3f2f89-5c9b-4dbe-8a4e-4c5b6a7f8e9d";

function render(node: ReactNode, qc = new QueryClient()): string {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, node));
}

function row(over: Partial<SkillRowView> = {}): SkillRowView {
  return {
    id: SKILL,
    name: "supplier-emails",
    title: "Supplier emails",
    description: "Writes supplier emails in our tone.",
    scope: { kind: "unit", unitId: OTHER, unitName: "Sales" },
    owner: { id: OWNER, name: "Ana" },
    viewer: { state: "none", channel: "stable", maintainer: false, canInstall: true },
    stable: { seq: 3, version: "1.2.0", outsideContent: false, warnings: 0 },
    archived: false,
    ...over,
  } as SkillRowView;
}

beforeEach(() => {
  h.permissions = ["skill.use"];
  h.search = "";
  h.markers = false;
  h.lists.clear();
  h.skillList = null;
  h.mutations = {};
  h.mutationsFor = [];
  h.replace.mockReset();
  h.push.mockReset();
  h.data = {};
  h.args = {};
  h.props = {};
  h.wc = {};
  h.lineCounts = new Map();
  h.importActs = {};
});
afterEach(() => {
  vi.clearAllMocks();
});

describe("each route renders inside ModuleGate module=skills and shows ModuleOff when denied", () => {
  const routes: Array<[string, () => Promise<ReactElement>, string]> = [
    ["section", async () => SkillsRoute(), "section"],
    ["new", async () => NewSkillRoute(), "new"],
    ["import", async () => ImportRoute(), "import"],
    ["skill", () => SkillRoute({ params: Promise.resolve({ skillId: SKILL }) }), "skill"],
    ["builtin", () => BuiltinRoute({ params: Promise.resolve({ name: "about-ocw" }) }), "builtin"],
  ];

  it.each(routes)("%s: off without the module, the container with it", async (_label, route, marker) => {
    h.markers = true;
    const element = await route();

    h.permissions = [];
    const off = render(element);
    expect(off).toContain('data-testid="module-off"');
    expect(off).toContain('data-module="skills"');
    expect(off).not.toContain("marker-");

    h.permissions = ["skill.use"];
    const on = render(element);
    expect(on).not.toContain('data-testid="module-off"');
    expect(on).toContain(`data-testid="marker-${marker}"`);
  });

  it("passes the skill id and the built-in name through", async () => {
    h.markers = true;
    const skill = render(await SkillRoute({ params: Promise.resolve({ skillId: SKILL }) }));
    expect(skill).toContain(`&quot;skillId&quot;:&quot;${SKILL}&quot;`);
    const builtin = render(await BuiltinRoute({ params: Promise.resolve({ name: "about-ocw" }) }));
    expect(builtin).toContain("&quot;name&quot;:&quot;about-ocw&quot;");
  });
});

describe("URL state tab, path, v, compare, review, draft and q is validated and invalid values fall back", () => {
  const p = (s: string) => new URLSearchParams(s);
  const ALL = ["overview", "files", "versions", "usage", "access"] as const;

  it("reads the list tab and query, falling back to mine and an empty query", () => {
    expect(skillsListState(p("tab=explore&q=pdf"))).toEqual({ tab: "explore", q: "pdf" });
    expect(skillsListState(p("tab=admin"))).toEqual({ tab: "mine", q: "" });
    expect(skillsListState(p(`q=${"a".repeat(101)}`))).toEqual({ tab: "mine", q: "" });
    expect(skillsListState(p("q=pd%01f"))).toEqual({ tab: "mine", q: "" });
    expect(skillsListState(p(`tab=shared&cursor=${"x".repeat(513)}`))).toEqual({ tab: "shared", q: "" });
  });

  it("keeps valid page state", () => {
    expect(skillPageState(p("tab=files&path=references/tone.md&v=3"), { tabs: ALL })).toEqual({
      tab: "files",
      path: "references/tone.md",
      v: 3,
      compare: null,
      review: null,
      draft: null,
    });
    expect(skillPageState(p("tab=versions&compare=2..5"), { tabs: ALL }).compare).toEqual({ from: 2, to: 5 });
  });

  it.each([
    "path=../x",
    "path=/etc/passwd",
    "path=a\\b",
    "path=a/b/c/d/e/f.md",
    "v=0",
    "v=03",
    "v=1e3",
    "compare=3..3",
    "compare=1..x",
    "review=not-an-id",
    "draft=<script>",
  ])("drops %s", (query) => {
    expect(skillPageState(p(`tab=files&${query}`), { tabs: ALL })).toEqual({
      tab: "files",
      path: null,
      v: null,
      compare: null,
      review: null,
      draft: null,
    });
  });

  it("falls back to Overview for a tab the viewer doesn't have; a built-in keeps Overview and Files", () => {
    expect(skillPageState(p("tab=access"), { tabs: ["overview", "files", "versions"] }).tab).toBe("overview");
    expect(skillPageState(p("tab=nope"), { tabs: ALL }).tab).toBe("overview");
    expect(skillPageState(p("tab=versions"), { tabs: null, builtin: true }).tab).toBe("overview");
    expect(skillPageState(p("tab=files&path=references/a.md"), { tabs: null, builtin: true })).toMatchObject({
      tab: "files",
      path: "references/a.md",
    });
  });

  it("opens Versions for a review and Files for a draft when no tab is given", () => {
    expect(skillPageState(p(`review=${REVIEW}`), { tabs: ALL })).toMatchObject({
      tab: "versions",
      review: REVIEW,
    });
    expect(skillPageState(p(`draft=${REVIEW}`), { tabs: ALL })).toMatchObject({
      tab: "files",
      draft: REVIEW,
    });
  });

  it("renders the unavailable state for an invalid skill id without a request", () => {
    const html = render(createElement(SkillPageContainer, { skillId: "nope" }));
    expect(html).toContain('data-testid="skill-unavailable"');
    expect(api.get).not.toHaveBeenCalled();
  });
});

describe("Install is one tap with Undo and the row updates on skill.updated", () => {
  it("a row's Install calls install once and opens no dialog", () => {
    h.lists.set("mine", {
      tab: "mine",
      groups: [{ key: "available", label: "Available", rows: [row()] }],
    });
    const html = render(createElement(SkillsSectionContainer));
    expect(html).toContain('data-testid="skill-list"');
    const actions = (h.skillList as { rowActions: { onInstall: (r: SkillRowView) => void } }).rowActions;
    actions.onInstall(row());
    expect(h.mutations.install?.mutate).toHaveBeenCalledTimes(1);
    expect(h.mutations.install?.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: SKILL, title: "Supplier emails" }),
    );
    for (const [name, m] of Object.entries(h.mutations)) {
      if (name !== "install") expect(m.mutate).not.toHaveBeenCalled();
    }
  });

  it("Install toasts with Undo, and Undo uninstalls", async () => {
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    vi.mocked(api.post).mockResolvedValue({ state: "installed", channel: "stable" });
    vi.mocked(api.del).mockResolvedValue({ state: "none", channel: "stable" });

    await new MutationObserver(qc, installMutationOptions(qc)).mutate({
      skillId: SKILL,
      title: "Supplier emails",
    });
    expect(api.post).toHaveBeenCalledWith(`/api/v1/skills/${SKILL}/install`, expect.anything());
    expect(toast).toHaveBeenCalledWith(
      "Installed «Supplier emails». Your agents, Work Zone sessions and AI chats can use it.",
      expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }),
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: skillQueryKeys.lists });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: skillQueryKeys.skill(SKILL) });

    const action = vi.mocked(toast).mock.calls[0]?.[1] as unknown as { action: { onClick: () => void } };
    action.action.onClick();
    await vi.waitFor(() =>
      expect(api.del).toHaveBeenCalledWith(`/api/v1/skills/${SKILL}/install`, expect.anything()),
    );
    // An Undo shows no toast of its own.
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("Uninstall toasts, and Undo installs again with the same channel", async () => {
    const qc = new QueryClient();
    vi.mocked(api.del).mockResolvedValue({ state: "none", channel: "candidate" });
    vi.mocked(api.post).mockResolvedValue({ state: "installed", channel: "candidate" });

    await new MutationObserver(qc, uninstallMutationOptions(qc)).mutate({
      skillId: SKILL,
      title: "Supplier emails",
      channel: "candidate",
    });
    expect(api.del).toHaveBeenCalledWith(`/api/v1/skills/${SKILL}/install`, expect.anything());
    expect(toast).toHaveBeenCalledWith(
      "Uninstalled «Supplier emails».",
      expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }),
    );
    const action = vi.mocked(toast).mock.calls[0]?.[1] as unknown as { action: { onClick: () => void } };
    action.action.onClick();
    await vi.waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(`/api/v1/skills/${SKILL}/install`, {
        body: { channel: "candidate" },
        schema: expect.anything(),
      }),
    );
  });

  it("the install cap toasts its refusal", async () => {
    const qc = new QueryClient();
    vi.mocked(api.post).mockRejectedValue(new ApiRequestError(409, "skill_install_cap", "cap"));
    await expect(
      new MutationObserver(qc, installMutationOptions(qc)).mutate({
        skillId: SKILL,
        title: "Supplier emails",
      }),
    ).rejects.toBeInstanceOf(ApiRequestError);
    expect(toast.error).toHaveBeenCalledWith("You've installed 50 skills. Uninstall one to install another.");
    expect(toast).not.toHaveBeenCalled();
  });
});

describe("an empty Yours or Available group shows its tab's empty state (UI-SPEC § 1.5)", () => {
  type Group = { id: string; rows: SkillRowView[]; empty?: ReactNode };
  const groupsOf = () => (h.skillList as { groups: Group[] }).groups;
  const html = (node: ReactNode) => renderToStaticMarkup(node as ReactElement).replaceAll("&#x27;", "'");
  const BUILT_IN = row({ id: null, name: "about-ocw", title: "About Tandem", scope: { kind: "builtin" } });

  it("My skills with no own skill: Yours holds the empty state with New skill and Explore, In use still lists", () => {
    h.permissions = ["skill.use", "skill.create"];
    h.lists.set("mine", {
      tab: "mine",
      groups: [
        { key: "yours", label: "Yours", rows: [] },
        { key: "in_use", label: "In use", rows: [BUILT_IN] },
      ],
    });
    render(createElement(SkillsSectionContainer));
    const [yours, inUse] = groupsOf();
    expect(yours?.id).toBe("yours");
    const empty = html(yours?.empty);
    expect(empty).toContain("No skills of your own yet");
    expect(empty).toContain("New skill");
    expect(empty).toContain("Explore");
    expect(inUse?.empty).toBeUndefined();
    expect(inUse?.rows).toHaveLength(1);
  });

  it("without skill.create, Yours says why and offers no New skill", () => {
    h.lists.set("mine", {
      tab: "mine",
      groups: [
        { key: "yours", label: "Yours", rows: [] },
        { key: "in_use", label: "In use", rows: [BUILT_IN] },
      ],
    });
    render(createElement(SkillsSectionContainer));
    const empty = html(groupsOf()[0]?.empty);
    expect(empty).toContain("Your organization doesn't let you create skills.");
    expect(empty).not.toContain("New skill");
  });

  it("Explore with nothing available: Available holds its empty state, Built in still lists", () => {
    h.search = "tab=explore";
    h.lists.set("explore", {
      tab: "explore",
      groups: [
        { key: "available", label: "Available to you", rows: [] },
        { key: "builtin", label: "Built in", rows: [BUILT_IN] },
      ],
    });
    render(createElement(SkillsSectionContainer));
    const [available, builtin] = groupsOf();
    expect(html(available?.empty)).toContain("Nothing new to explore");
    expect(builtin?.empty).toBeUndefined();
  });

  it("other groups keep no empty state of their own", () => {
    h.search = "tab=shared";
    h.lists.set("shared", {
      tab: "shared",
      groups: [
        { key: "offers", label: "Offers", rows: [] },
        { key: "shared", label: "Shared with you", rows: [] },
      ],
    });
    render(createElement(SkillsSectionContainer));
    for (const g of groupsOf()) expect(g.empty).toBeUndefined();
  });
});

// ---------------------------------------------------------------- Task 3: the page's tabs, dialogs, New and Import

const SHA = "a".repeat(64);
const IMPORT = "9f4a3a9a-6dac-4ecf-9b5f-5d6c7b8a9fae";

function detail(
  over: Partial<SkillDetailView> = {},
  viewer: Partial<SkillDetailView["viewer"]> = {},
): SkillDetailView {
  return {
    id: SKILL,
    name: "supplier-emails",
    title: "Supplier emails",
    description: "Writes supplier emails in our tone.",
    scope: { kind: "unit", unitId: OTHER, unitName: "Sales" },
    owner: { id: OWNER, name: "Ana" },
    viewer: { state: "installed", channel: "stable", maintainer: true, canInstall: true, ...viewer },
    stable: { seq: 3, version: "1.2.0", outsideContent: false, warnings: 0 },
    candidate: null,
    running: null,
    shown: { seq: 3, version: "1.2.0", outsideContent: false, warnings: 0 },
    body: "# Supplier emails",
    outsideContent: false,
    archived: false,
    workingCopy: { baseSeq: 3, changedFiles: 1 },
    tabs: ["overview", "files", "versions", "usage", "access"],
    acts: { share: true, publish: true, enforce: true, archive: true, delete: true },
    ...over,
  } as unknown as SkillDetailView;
}

const reader = () =>
  detail({ tabs: ["overview", "files", "versions", "usage"], workingCopy: undefined }, { maintainer: false });

function seedPage(d: SkillDetailView = detail()) {
  h.data.me = { user: { id: OWNER }, organization: { id: "ac44bc13-c0ba-4715-9e1f-c3226212c46b" } };
  h.data.detail = d;
  h.data.versions = [
    {
      seq: 3,
      version: "1.2.0",
      labels: ["stable"],
      outsideContent: false,
      reviewed: null,
      findings: { block: 0, warn: 0 },
    },
  ];
  h.data.files = {
    source: { kind: "working" },
    files: [
      { path: "SKILL.md", kind: "text", bytes: 120, sha256: SHA, change: "none" },
      { path: "references/tone.md", kind: "text", bytes: 80, sha256: SHA, change: "modified" },
    ],
  };
  h.data.file = { path: "references/tone.md", kind: "text", bytes: 80, sha256: SHA };
  h.data.working = {
    skillId: SKILL,
    base: { seq: 3, version: "1.2.0", outsideContent: false, warnings: 0 },
    draftId: null,
    files: [
      {
        path: "references/tone.md",
        change: "modified",
        kind: "text",
        bytes: 80,
        sha256: SHA,
        conflict: false,
      },
    ],
    updatedAt: "2026-12-01T10:00:00.000Z",
  };
}

const page = (initialDialog?: SkillPageDialog) =>
  render(createElement(SkillPageContainer, { skillId: SKILL, initialDialog }));
const props = <T = Record<string, (...a: unknown[]) => unknown>>(name: string) => h.props[name] as T;
/** The `onSuccess` a container passed with its first `mutate` call. */
const successOf = (m: { mutate: ReturnType<typeof vi.fn> } | undefined) =>
  (m?.mutate.mock.calls[0]?.[1] as { onSuccess: (r?: unknown) => void } | undefined)?.onSuccess ??
  (() => {
    throw new Error("no onSuccess");
  });
const lastHref = () => String(h.replace.mock.calls.at(-1)?.[0] ?? h.push.mock.calls.at(-1)?.[0]);

describe("the review sheet opens from ?review= and approves once with the manifest sha", () => {
  const review = { id: REVIEW, skillId: SKILL, manifestSha: SHA, version: { seq: 3, version: "1.2.0" } };

  it("opens, approves and rejects bound to the manifest, and closing keeps the tab", () => {
    seedPage();
    h.data.review = review;
    h.search = `tab=overview&review=${REVIEW}`;
    page();
    expect(h.args.useSkillPageReview).toEqual([REVIEW]);
    const sheet = props<{
      open: boolean;
      state: string;
      onApprove: (a: { readScripts: boolean }) => void;
      onReject: (r: string) => void;
      onOpenChange: (o: boolean) => void;
    }>("SkillReviewSheet");
    expect(sheet).toMatchObject({ open: true, state: "ready" });

    sheet.onApprove({ readScripts: true });
    expect(h.mutations.decideReview?.mutate).toHaveBeenCalledTimes(1);
    expect(h.mutations.decideReview?.mutate).toHaveBeenCalledWith({
      reviewId: REVIEW,
      outcome: "approve",
      readScripts: true,
      manifestSha: SHA,
    });
    sheet.onReject("Too broad for Sales.");
    expect(h.mutations.decideReview?.mutate).toHaveBeenLastCalledWith({
      reviewId: REVIEW,
      outcome: "reject",
      reason: "Too broad for Sales.",
      manifestSha: SHA,
    });

    sheet.onOpenChange(false);
    expect(lastHref()).toBe(`/skills/${SKILL}`);
  });

  it("no ?review= means no sheet; a bad id never asks", () => {
    seedPage();
    h.search = "review=nope";
    page();
    expect(h.props.SkillReviewSheet).toBeUndefined();
    expect(h.args.useSkillPageReview).toEqual([null]);
  });
});

describe("Files mounts the viewer, Keep change and the changes bar for maintainers only", () => {
  it("a maintainer edits the working copy: Keep change adapter, toolbar and changes bar", () => {
    seedPage();
    h.search = "tab=files&path=references/tone.md";
    page();
    expect(h.args.useSkillFiles).toEqual([SKILL, "working"]);
    expect(h.args.useWorkingCopy).toEqual([SKILL, true]);
    expect(props("FilesTab")).toMatchObject({
      canEdit: true,
      workingCopy: { changed: 1 },
      selectedVersion: "working",
    });
    expect(props("FileViewer")).toMatchObject({
      host: "files",
      adapters: { edit: { adapter: "skill", skillId: SKILL, path: "references/tone.md" } },
    });
    expect(h.props.NewFileDialog).toBeDefined();
    expect(h.props.UploadFileButton).toBeDefined();
    expect(props("ChangesBar")).toMatchObject({ changed: 1, baseVersion: "1.2.0", conflicts: null });
  });

  it("a base-moved Save names its files until the copy is read again; then the copy's own flags decide", () => {
    seedPage();
    h.search = "tab=files";
    const moved = new ApiRequestError(409, "skill_base_moved", "moved", {
      current: { seq: 4, version: "1.3.0" },
      conflicts: ["references/tone.md"],
    });
    h.wc.save = { mutate: vi.fn(), isPending: false, error: moved, submittedAt: 2_000 } as never;
    Object.assign(h.wc, { dataUpdatedAt: 1_000 });
    page();
    expect(props("ChangesBar")).toMatchObject({
      conflicts: { savedVersion: "1.3.0", paths: ["references/tone.md"] },
    });

    // Keep mine cleared the flag and the copy was read after the Save: the bar is the plain one again.
    Object.assign(h.wc, { dataUpdatedAt: 3_000 });
    page();
    expect(props("ChangesBar")).toMatchObject({ conflicts: null });
  });

  it("Save version names each modified file's +N −M once they are read", () => {
    seedPage();
    h.search = "tab=files";
    h.lineCounts = new Map([["references/tone.md", { added: 4, removed: 2 }]]);
    page({ kind: "save-version" });
    expect(props<{ files: unknown[] }>("SaveVersionDialog").files).toEqual([
      { path: "references/tone.md", added: 4, removed: 2, status: "modified" },
    ]);
  });

  it("Save version sends one save with the bump and changelog", () => {
    seedPage();
    h.search = "tab=files";
    page({ kind: "save-version" });
    const dialog = props<{ open: boolean; files: unknown[]; onConfirm: (v: unknown) => void }>(
      "SaveVersionDialog",
    );
    expect(dialog.open).toBe(true);
    // The counts are read while the dialog is open: each modified text file against the version it started from.
    expect(h.args.useWorkingLineCounts).toEqual([
      SKILL,
      3,
      [{ path: "references/tone.md", sha256: SHA }],
      true,
    ]);
    expect(dialog.files).toEqual([
      { path: "references/tone.md", added: null, removed: null, status: "modified" },
    ]);
    dialog.onConfirm({ bump: "minor", changelog: "Warmer tone." });
    expect(h.wc.save?.mutate).toHaveBeenCalledTimes(1);
    expect(h.wc.save?.mutate).toHaveBeenCalledWith(
      { bump: "minor", changelog: "Warmer tone." },
      expect.anything(),
    );
  });

  it("a reader sees the stable version read only: no adapter, no toolbar, no changes bar", () => {
    seedPage(reader());
    h.search = "tab=files&path=SKILL.md";
    page();
    expect(h.args.useSkillFiles).toEqual([SKILL, 3]);
    expect(h.args.useWorkingCopy).toEqual([SKILL, false]);
    expect(props("FilesTab")).toMatchObject({ canEdit: false, workingCopy: null });
    expect(props("FileViewer")).toMatchObject({ adapters: {} });
    expect(h.props.NewFileDialog).toBeUndefined();
    expect(h.props.ChangesBar).toBeUndefined();
  });

  it("?draft= loads an agent's draft into a maintainer's working copy, never a reader's", () => {
    seedPage();
    h.search = `draft=${REVIEW}`;
    page();
    expect(h.wc.loadDraft?.mutate).toHaveBeenCalledWith({ draftId: REVIEW }, expect.anything());

    h.wc = {};
    seedPage(reader());
    page();
    expect(h.args.useLoadDraft).toEqual([SKILL, REVIEW, false]);
    expect(h.wc.loadDraft?.mutate ?? vi.fn()).not.toHaveBeenCalled();
  });

  it("a loaded draft leaves the URL, so a reload never loads it again over later changes", () => {
    seedPage();
    h.search = `tab=files&draft=${REVIEW}`;
    page();
    const call = vi.mocked(h.wc.loadDraft?.mutate ?? vi.fn()).mock.calls.at(-1);
    expect(h.replace).not.toHaveBeenCalled();
    (call?.[1] as { onSuccess?: () => void } | undefined)?.onSuccess?.();
    expect(lastHref()).toBe(`/skills/${SKILL}?tab=files`);
  });
});

describe("Access dialogs send one call each and Require shows the live count", () => {
  const access = {
    scope: { kind: "unit", unitId: OTHER, unitName: "Sales" },
    published: null,
    grants: [{ id: IMPORT, kind: "user", level: "use", grantee: { id: OTHER, name: "Luis" } }],
    rules: [],
    publishTargets: { org: true, units: [{ id: OTHER, name: "Sales", kind: "team", readable: true }] },
    enforceTargets: { org: true, units: [{ id: OTHER, name: "Sales", kind: "team", readable: true }] },
    reviewers: 2,
  };

  it("the Access tab's grant removal is one unshare", () => {
    seedPage();
    h.data.access = access;
    h.search = "tab=access";
    page();
    props("AccessTab").onGrantRemove?.(access.grants[0]);
    expect(h.mutations.unshare?.mutate).toHaveBeenCalledTimes(1);
    expect(h.mutations.unshare?.mutate).toHaveBeenCalledWith({ grantId: IMPORT, name: "Luis" });
  });

  it("Require asks the live count for the chosen team and requires once", () => {
    seedPage();
    h.data.access = access;
    h.data.impact = { people: 12 };
    page({ kind: "require", target: { kind: "unit", unitId: OTHER } });
    expect(h.args.useSkillRuleImpact?.at(-1)).toEqual([SKILL, `unit:${OTHER}`]);
    const dialog = props<{ impact: unknown; onConfirm: (v: unknown) => void }>("RequireDialog");
    expect(dialog.impact).toEqual({ state: "ready", count: 12, unitName: "Sales" });
    dialog.onConfirm({ target: { kind: "unit", unitId: OTHER }, version: "stable" });
    expect(h.mutations.require?.mutate).toHaveBeenCalledTimes(1);
    expect(h.mutations.require?.mutate).toHaveBeenCalledWith(
      { target: { kind: "unit", unitId: OTHER }, version: "stable", title: "Supplier emails", unit: "Sales" },
      expect.anything(),
    );
  });

  it("no target yet: the count loads and nothing is asked", () => {
    seedPage();
    h.data.access = access;
    page({ kind: "require" });
    expect(h.args.useSkillRuleImpact?.at(-1)).toEqual([SKILL, null]);
    expect(props("RequireDialog").impact).toEqual({ state: "loading" });
  });

  it("Share, Archive, Delete and Publish each send one call", () => {
    seedPage();
    h.data.access = access;
    page({ kind: "share" });
    props("ShareDialog").onShare?.([{ kind: "user", id: OTHER, level: "use" }]);
    expect(h.mutations.share?.mutate).toHaveBeenCalledTimes(1);

    page({ kind: "archive" });
    props("ArchiveDialog").onConfirm?.();
    expect(h.mutations.archive?.mutate).toHaveBeenCalledWith({ title: "Supplier emails" }, expect.anything());

    page({ kind: "delete" });
    props("DeleteSkillDialog").onConfirm?.();
    expect(h.mutations.remove?.mutate).toHaveBeenCalledTimes(1);
    successOf(h.mutations.remove)();
    expect(h.push).toHaveBeenCalledWith("/skills");

    page({ kind: "publish" });
    props("PublishDialog").onSend?.({ kind: "unit", id: OTHER });
    expect(h.mutations.publish?.mutate).toHaveBeenCalledTimes(1);
    expect(h.mutations.publish?.mutate).toHaveBeenCalledWith(
      { target: { kind: "unit", id: OTHER }, seq: 3 },
      expect.anything(),
    );
    successOf(h.mutations.publish)({
      reviewId: REVIEW,
      selfReview: true,
    });
    expect(lastHref()).toBe(`/skills/${SKILL}?tab=versions&review=${REVIEW}`);
  });
});

describe("Publish shows the chosen target's reviewers, name clash and the stable version's scan (07.27-39)", () => {
  const warn = { code: "download_execute", severity: "warn", path: "scripts/draft.py", line: 2, count: 1 };
  const personal = {
    scope: { kind: "personal" },
    published: null,
    grants: [],
    rules: [],
    publishTargets: {
      org: true,
      orgReviewers: 1,
      orgSelfOnly: true,
      orgNameTaken: false,
      units: [
        {
          id: OTHER,
          name: "Sales",
          kind: "team",
          readable: true,
          reviewers: 3,
          selfOnly: false,
          nameTaken: true,
        },
      ],
    },
    enforceTargets: { org: false, units: [] },
    reviewers: 0,
    publishFindings: [warn],
  };

  it("the first target (a team): who reviews there, its name clash and the warnings", () => {
    seedPage();
    h.data.access = personal;
    page({ kind: "publish" });
    expect(props("PublishDialog")).toMatchObject({
      reviewers: { count: 3, selfOnly: false },
      checks: {
        blocking: 0,
        warnings: [warn],
        outside: false,
        nameClash: { target: "Sales", name: "supplier-emails" },
      },
    });
  });

  it("the company chosen: the only admin reviews it herself, and no clash", () => {
    seedPage();
    h.data.access = personal;
    page({ kind: "publish", target: { kind: "org" } });
    expect(props("PublishDialog")).toMatchObject({
      reviewers: { count: 1, selfOnly: true },
      checks: { nameClash: null },
    });
  });
});

describe("the review sheet reads file bodies from the review's details (07.27-39)", () => {
  it("texts the details carry are ready at once; nothing is fetched for them", () => {
    seedPage();
    h.data.review = {
      id: REVIEW,
      skillId: SKILL,
      manifestSha: SHA,
      version: { seq: 3, version: "1.2.0" },
      details: {
        files: [
          { path: "scripts/draft.py", kind: "text", bytes: 9, findings: 1, script: true, text: "print(1)\n" },
        ],
      },
    };
    h.search = `review=${REVIEW}`;
    page();
    const sheet = props<{ fileTexts: Record<string, unknown>; onLoadFile: (p: string) => void }>(
      "SkillReviewSheet",
    );
    expect(sheet.fileTexts).toEqual({ "scripts/draft.py": { state: "ready", text: "print(1)\n" } });
  });
});

describe("New skill from ?draft= prefills and creates with draftId; Import applies the chosen names with previewHash", () => {
  const draft = {
    draftId: REVIEW,
    mode: "new",
    name: "supplier-emails",
    title: "Supplier emails",
    description: "Writes supplier emails in our tone.",
    body: "# Supplier emails",
    outsideContent: true,
  };

  it("prefills from a new-skill draft and creates with its draftId", () => {
    h.permissions = ["skill.use", "skill.create"];
    h.search = `draft=${REVIEW}`;
    h.data.draft = draft;
    render(createElement(NewSkillContainer));
    expect(h.args.useSkillDraftPrefill).toEqual([REVIEW]);
    const form = props<{ prefill: unknown; canCreate: boolean; onCreate: (r: unknown) => void }>(
      "NewSkillPage",
    );
    expect(form.canCreate).toBe(true);
    expect(form.prefill).toMatchObject({ draftId: REVIEW, title: "Supplier emails", tainted: true });
    // A view that does not name its source reads generically (the strip never invents a name).
    expect(form.prefill).toMatchObject({ agentName: null, chatTitle: null });
    form.onCreate({ name: "supplier-emails", title: "Supplier emails" });
    expect(h.mutations.create?.mutate).toHaveBeenCalledTimes(1);
    expect(h.mutations.create?.mutate).toHaveBeenCalledWith(
      { name: "supplier-emails", title: "Supplier emails", draftId: REVIEW },
      expect.anything(),
    );
    successOf(h.mutations.create)({
      skillId: SKILL,
    });
    expect(h.push).toHaveBeenCalledWith(`/skills/${SKILL}`);
  });

  it("the strip names the agent and the chat the draft came from (UI-SPEC § 3)", () => {
    h.permissions = ["skill.use", "skill.create"];
    h.search = `draft=${REVIEW}`;
    h.data.draft = { ...draft, source: { agentName: "Nova", chatTitle: "Q1 suppliers" } };
    render(createElement(NewSkillContainer));
    expect(props<{ prefill: unknown }>("NewSkillPage").prefill).toMatchObject({
      agentName: "Nova",
      chatTitle: "Q1 suppliers",
    });
  });

  it("an update draft or a bad id prefills nothing", () => {
    h.search = `draft=${REVIEW}`;
    h.data.draft = { ...draft, mode: "update" };
    render(createElement(NewSkillContainer));
    expect(props("NewSkillPage").prefill).toBeUndefined();
    h.search = "draft=nope";
    render(createElement(NewSkillContainer));
    expect(h.args.useSkillDraftPrefill).toEqual([null]);
  });

  it("the preview starts with the importable skills and applies them with the preview hash", () => {
    const item = (name: string, status: string, conflictSkillId: string | null = null) => ({
      name,
      folder: name,
      title: name,
      status,
      conflictSkillId,
      appliedSkillId: null,
    });
    h.search = `id=${IMPORT}`;
    h.data.today = { count: 1, limit: 20, maxBytes: 10_000_000, allowedHosts: ["github.com"] };
    h.data.import = {
      id: IMPORT,
      status: "ready",
      updateSkillId: null,
      previewHash: SHA,
      skills: [item("tone", "ok"), item("secrets", "blocked"), item("emails", "conflict", OTHER)],
    };
    render(createElement(ImportSkillsContainer));
    expect(h.args.useSkillImportView).toEqual([IMPORT]);
    expect(props("ImportSkillsPage")).toMatchObject({ phase: "preview", today: { count: 1, limit: 20 } });
    const preview = props<{ selected: Set<string>; onApply: () => void }>("ImportSkillsPreview");
    expect([...preview.selected]).toEqual(["tone"]);
    preview.onApply();
    expect(h.importActs.apply?.mutate).toHaveBeenCalledTimes(1);
    expect(h.importActs.apply?.mutate).toHaveBeenCalledWith(
      { importId: IMPORT, names: ["tone"], previewHash: SHA },
      expect.anything(),
    );
  });

  it("a bad import id never asks and shows the source choice", () => {
    h.search = "id=nope";
    render(createElement(ImportSkillsContainer));
    expect(h.args.useSkillImportView).toEqual([null]);
    expect(props("ImportSkillsPage").phase).toBe("choose");
  });

  it("a ZIP goes to the presigned URL, then the import is marked uploaded", async () => {
    const view = { id: IMPORT, status: "parsing" };
    vi.mocked(api.post)
      .mockResolvedValueOnce({ importId: IMPORT, upload: { url: "https://s3.test/put", expiresAt: "x" } })
      .mockResolvedValueOnce(view);
    const upload = vi.fn(async () => undefined);
    const file = new File(["PK"], "skills.zip", { type: "application/zip" });
    const signal = new AbortController().signal;
    const onProgress = vi.fn();
    await expect(runZipImport({ file, updateSkillId: SKILL, signal, onProgress }, upload)).resolves.toBe(
      view,
    );
    expect(api.post).toHaveBeenNthCalledWith(1, "/api/v1/skill-imports", {
      body: { source: "zip", filename: "skills.zip", bytes: 2, updateSkillId: SKILL },
      schema: expect.anything(),
    });
    expect(upload).toHaveBeenCalledWith("https://s3.test/put", file, signal, onProgress);
    expect(api.post).toHaveBeenNthCalledWith(2, `/api/v1/skill-imports/${IMPORT}/uploaded`, {
      schema: expect.anything(),
    });
  });
});
