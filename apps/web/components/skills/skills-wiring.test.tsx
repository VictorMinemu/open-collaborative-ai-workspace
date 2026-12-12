import type { SkillListGroup, SkillRowView } from "@ocw/contracts";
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
import { ApiRequestError, api } from "@/lib/api";
import { installMutationOptions, skillQueryKeys, uninstallMutationOptions } from "@/lib/skills-queries";
import {
  SkillPageContainer,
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
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/skills-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/skills-queries")>();
  const fake = () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(async () => undefined),
    reset: vi.fn(),
    isPending: false,
    error: null,
    variables: undefined,
  });
  return {
    ...actual,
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
  const actual = await importOriginal<typeof import("./skill-list")>();
  return {
    ...actual,
    SkillList: (props: Props) => {
      h.skillList = props;
      return createElement("div", { "data-testid": "skill-list" });
    },
  };
});
vi.mock("@/components/skills/skills-containers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./skills-containers")>();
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
