import type { DeviceFolder, WorkProjectCreation, WorkProjectCreationTarget } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { wpcKeys } from "@/lib/work-project-creation-queries";

vi.mock("next/link", () => ({
  default: ({ children }: { children: unknown }) => <span>{children as never}</span>,
}));

const { NewProjectForm, EMPTY_DRAFT } = await import("../new-project-dialog");
const { CreatedPanel } = await import("./created-panel");
const { FolderLevel } = await import("./folder-browser");
const {
  buildCreationRequest,
  createdView,
  creationErrorPatch,
  deviceFolders,
  folderListError,
  nameAfterFolder,
  pickedFolderError,
  previewLine,
  progressStep,
} = await import("./model");

/** ADR-0128: a project of a folder that already exists on one of the viewer's own computers. */

const id = (n: string) => `01a11635-d6e7-7c87-9f17-0000000000${n}`;
const REF = "7d9f0c1e-5a55-4c39-9d0e-0b6f4d2f8a11";
const target = (over: Partial<WorkProjectCreationTarget>): WorkProjectCreationTarget => ({
  deviceId: id("c1"),
  name: "Ana's MacBook",
  hostKind: "desktop",
  online: true,
  mine: true,
  clone: true,
  folders: true,
  ready: true,
  reason: null,
  ...over,
});
const mac = target({});
const oldMac = target({ deviceId: id("c2"), name: "Old Mac", folders: false });
const server = target({ deviceId: id("c3"), name: "Company server", hostKind: "service", mine: false });
const noop = () => undefined;
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();

const folders: DeviceFolder[] = [
  { id: id("f1"), name: "garden", git: true, project: false },
  { id: id("f2"), name: "Taxes 2026", git: false, project: true },
];

function form(over: Partial<Parameters<typeof NewProjectForm>[0]> = {}) {
  const qc = new QueryClient();
  qc.setQueryData(wpcKeys.folder(mac.deviceId, null), { folders, truncated: false });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <NewProjectForm
        parents={[]}
        parentsLoading={false}
        parent={null}
        personal
        targets={{ devices: [mac, oldMac, server], cloneHosts: ["github.com"] }}
        targetsLoading={false}
        deviceId={mac.deviceId}
        draft={{ ...EMPTY_DRAFT, name: "Garden" }}
        onDraftChange={noop}
        canManageWorkZone={false}
        pending={false}
        formError={undefined}
        onSubmit={noop}
        onCancel={noop}
        onCreateWithoutFolder={noop}
        creatingWithoutFolder={false}
        {...over}
      />
    </QueryClientProvider>,
  );
}
const radio = (html: string, testId: string) =>
  html.match(/<button[^>]*>/g)?.find((b) => b.includes(`data-testid="${testId}"`)) ?? "";

const chosen = { ...EMPTY_DRAFT, name: "Garden", existing: true, folder: { id: REF, name: "garden" } };

describe("the form", () => {
  it("creates a new folder by default and offers one that already exists", () => {
    const out = form();
    expect(radio(out, "new-project-folder-new")).toContain('aria-checked="true"');
    expect(radio(out, "new-project-folder-existing")).toContain('aria-checked="false"');
    expect(out).not.toContain('data-testid="new-project-folder-browser"');
    expect(text(out)).toContain("Creates «Personal / garden» on Ana's MacBook");
    expect(out).toContain('data-testid="new-project-git-toggle"');
  });

  it("with a folder of their own: the computer's folders, no Git URL and no promise to create one", () => {
    const out = form({ draft: { ...EMPTY_DRAFT, existing: true, gitOpen: true, url: "https://x" } });
    expect(out).toContain('data-testid="new-project-folder-browser"');
    expect(text(out)).toContain("garden Git");
    expect(text(out)).toContain("Taxes 2026 Already a project");
    expect(out).not.toContain('data-testid="new-project-preview"');
    expect(out).not.toContain("new-project-git");
  });

  it("the chosen folder: its name, Change, and that nothing in it changes", () => {
    const out = form({
      draft: { ...chosen, deviceId: mac.deviceId },
    });
    expect(out).toContain('data-testid="new-project-folder-chosen"');
    expect(out).not.toContain('data-testid="new-project-folder-browser"');
    expect(text(out)).toContain("Uses «garden» on Ana's MacBook. Its files stay as they are.");
    expect(out).not.toContain(REF);
  });

  it("a folder never moves to another computer with Where", () => {
    const out = form({ draft: { ...chosen, deviceId: id("c9") } });
    expect(out).not.toContain('data-testid="new-project-folder-chosen"');
    expect(out).toContain('data-testid="new-project-folder-browser"');
  });

  it("shows why a folder couldn't be used under it", () => {
    const out = form({ draft: { ...EMPTY_DRAFT, existing: true, folderError: "Choose a folder" } });
    expect(out).toMatch(/role="alert"[^>]*data-testid="new-project-folder-error"[^>]*>Choose a folder/);
  });

  it("an older runtime says what to update; someone else's server offers nothing", () => {
    const old = form({
      deviceId: oldMac.deviceId,
      draft: { ...EMPTY_DRAFT, name: "Garden", existing: true },
    });
    expect(old).not.toContain('data-testid="new-project-folder"');
    expect(text(old)).toContain("Update Tandem on Old Mac to choose a folder that already exists there.");
    expect(text(old)).toContain("Creates «Personal / garden» on Old Mac");
    const shared = form({ personal: false, deviceId: server.deviceId });
    expect(shared).not.toContain("new-project-folder");
  });
});

describe("looking through the folders", () => {
  const level = (over: Partial<Parameters<typeof FolderLevel>[0]> = {}) =>
    renderToStaticMarkup(
      <FolderLevel
        id="use"
        current={null}
        parentName="Home"
        list={{ folders, truncated: false }}
        loading={false}
        error={undefined}
        onBack={noop}
        onOpen={noop}
        onRetry={noop}
        onChoose={noop}
        {...over}
      />,
    );
  const use = (html: string) => radio(html, "folder-use");

  it("the home folder can't be used itself and has no way back", () => {
    const out = level();
    expect(use(out)).toContain('disabled=""');
    expect(out).not.toContain('data-testid="folder-back"');
    expect(text(out)).toContain("Open the folder you want to use.");
  });

  it("speaks Spanish on the agent's card", () => {
    const out = text(level({ language: "es" }));
    expect(out).toContain("Abre la carpeta que quieras usar.");
    expect(out).toContain("Usar esta carpeta");
    expect(out).not.toContain("Use this folder");
  });

  it("an open folder can be used, unless it is already a project", () => {
    const open = level({ current: { id: id("f1"), name: "garden", project: false } });
    expect(use(open)).not.toContain('disabled=""');
    expect(open).toContain('aria-label="Back to Home"');
    const taken = level({ current: { id: id("f2"), name: "Taxes 2026", project: true } });
    expect(use(taken)).toContain('disabled=""');
    expect(text(taken)).toContain("This folder is already a project.");
  });

  it("empty, loading, cut and failed levels", () => {
    expect(text(level({ list: { folders: [], truncated: false } }))).toContain("No folders inside.");
    expect(text(level({ list: undefined, loading: true }))).toContain("Loading folders");
    expect(text(level({ list: { folders, truncated: true } }))).toContain("Only the first 2 folders");
    const failed = level({ list: undefined, error: "This folder isn't there anymore." });
    expect(failed).toContain('role="alert"');
    expect(text(failed)).toContain("Try again");
    expect(text(failed)).not.toContain("No folders inside.");
  });

  it("a long level gets a filter", () => {
    expect(level()).not.toContain("Filter folders");
    const many = Array.from({ length: 13 }, (_, i) => ({
      ...folders[0]!,
      id: id(`${10 + i}`),
      name: `p${i}`,
    }));
    expect(level({ list: { folders: many, truncated: false } })).toContain("Filter folders");
  });
});

describe("model", () => {
  it("deviceFolders: own recent computers only", () => {
    const all = [mac, oldMac, server];
    expect(all.map((t) => deviceFolders(all, t.deviceId))).toEqual(["yes", "update", "no"]);
    expect(deviceFolders(all, null)).toBe("no");
  });

  it("sends the device's reference and never a Git URL with it", () => {
    expect(
      buildCreationRequest({
        name: " Garden ",
        parentId: null,
        deviceId: mac.deviceId,
        gitOpen: true,
        url: "https://github.com/acme/site",
        hosts: ["github.com"],
        folder: REF,
      }),
    ).toEqual({
      name: "Garden",
      parentId: null,
      deviceId: mac.deviceId,
      source: { kind: "folder", folder: REF },
    });
  });

  it("names the project after the folder, never over a typed name", () => {
    expect(nameAfterFolder("", false, "garden")).toBe("garden");
    expect(nameAfterFolder("old-folder", false, "garden")).toBe("garden");
    expect(nameAfterFolder("Allotment", true, "garden")).toBe("Allotment");
    expect(nameAfterFolder("", false, "x".repeat(255)).length).toBeLessThan(255);
  });

  it("the preview, progress and result say it is their folder", () => {
    expect(previewLine({ team: "Personal", name: "G", where: "Ana's MacBook", existing: "garden" })).toBe(
      "Uses «garden» on Ana's MacBook. Its files stay as they are.",
    );
    expect(progressStep({ phase: "adding", where: "Ana's MacBook" })).toBe(
      "Adding the folder on Ana's MacBook…",
    );
    const view = createdView(
      {
        id: id("d1"),
        state: "done",
        phase: "done",
        name: "Garden",
        parentId: null,
        deviceId: mac.deviceId,
        sourceKind: "folder",
        cloneHost: null,
        error: null,
        unitId: null,
        folderId: id("f9"),
        folder: "my-garden",
        suffixed: false,
        createdAt: "2026-12-25T10:00:00.000Z",
        expiresAt: "2026-12-25T10:10:00.000Z",
      } satisfies WorkProjectCreation,
      { team: "Personal", device: "Ana's MacBook", mine: false, folder: "My Garden" },
    );
    expect(view).toMatchObject({ existing: true, folder: "My Garden" });
    expect(text(renderToStaticMarkup(<CreatedPanel created={view!} onStartSession={noop} />))).toContain(
      "«My Garden» on Ana's MacBook",
    );
  });

  it("failures of the folder go under it", () => {
    const ctx = { device: "Ana's MacBook", team: "Personal", name: "Garden", host: null };
    for (const code of ["folder_unavailable", "folder_refused", "folder_in_use"] as const)
      expect(creationErrorPatch(code, ctx, false)).toEqual({
        folderError: expect.any(String),
        focus: "project-folder-choose",
      });
    expect(creationErrorPatch("folder_unsupported", ctx, false).focus).toBe("new-project-submit");
  });

  it("the native picker: silent when cancelled or on another computer", () => {
    expect(pickedFolderError("canceled", "Mac")).toBeNull();
    expect(pickedFolderError("other_device", "Mac")).toBeNull();
    for (const r of ["refused", "in_use", "failed"] as const)
      expect(pickedFolderError(r, "Mac")).toBeTruthy();
  });

  it("a list that didn't load has a fixed sentence, never the server's words", () => {
    const of = (code: string) => folderListError(new ApiRequestError(409, code, "/Users/ana/secret"), "Mac");
    expect(of("device_timeout")).toContain("It may be asking for permission on its screen.");
    expect(of("folder_denied")).toContain("doesn't let Tandem read this folder");
    for (const c of [
      "folder_unavailable",
      "device_offline",
      "device_not_accepting",
      "folder_unsupported",
      "x",
    ])
      expect(of(c)).not.toContain("/Users");
    expect(folderListError(new Error("boom"), "Mac")).toBe("Couldn't load the folders. Try again.");
  });
});
