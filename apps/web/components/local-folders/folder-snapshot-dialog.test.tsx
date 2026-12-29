import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SnapshotBody, SnapshotChoices, SnapshotGuidance } from "./folder-snapshot-dialog";
import { type SnapshotDraft, snapshotSelection } from "./snapshot-api";

const folder = {
  folderId: randomUUID(),
  alias: "Studio notes",
  deviceId: randomUUID(),
  revision: 2,
  online: true,
  pendingSync: false,
  grants: [],
  writeSupported: true,
};
const target = {
  serviceDeviceId: randomUUID(),
  serviceOwnerName: "Rae",
  serviceOwnerId: randomUUID(),
  serviceName: "Build box",
  administrators: 2,
  runtime: "codex" as const,
  models: ["model-a", "model-b"],
};
const draft: SnapshotDraft = {
  folderId: folder.folderId,
  serviceDeviceId: target.serviceDeviceId,
  runtime: "codex",
  model: "model-a",
  transport: "git",
  ref: "HEAD",
};

it("requires an approved, connected source and a distinct eligible server, without granting any bot", () => {
  const id = randomUUID();
  const prepare = (start: SnapshotDraft = draft) => snapshotSelection(start, id, folder, [target]);
  const git = prepare();
  expect(git).toMatchObject({ startId: id, source: { kind: "git", ref: "HEAD" }, revision: 2 });
  expect(git).not.toHaveProperty("grants");
  for (const changed of [
    { model: "missing" },
    { ref: "../unsafe" },
    { runtime: "claude-code" as const },
    { serviceDeviceId: folder.deviceId },
  ]) {
    expect(prepare({ ...draft, ...changed })).toBeNull();
  }
  for (const changed of [{ online: false }, { pendingSync: true }, { deviceId: target.serviceDeviceId }]) {
    expect(snapshotSelection(draft, id, { ...folder, ...changed }, [target])).toBeNull();
  }
  expect(snapshotSelection(draft, id, folder, [])).toBeNull();
  expect(prepare({ ...draft, transport: "archive", ref: "../unsafe" })?.source).toEqual({ kind: "archive" });
});
it("labels both choices and explains why the server and the native picker can be unavailable", () => {
  const markup = renderToStaticMarkup(
    <SnapshotChoices
      draft={draft}
      folders={[folder]}
      destinations={[]}
      busy={false}
      onChange={vi.fn()}
      onChoose={vi.fn()}
    />,
  );
  for (const text of [
    "Studio notes",
    "Choose a folder",
    "Git revision",
    "Folder archive",
    "Save open files first",
    "No compatible server",
  ])
    expect(markup).toContain(text);
  expect(markup).not.toContain("Share with a bot");
  expect(renderToStaticMarkup(<SnapshotGuidance />)).toContain("Open Tandem");
});

it("makes the scroll container a named tab stop when the preview replaces the inputs", () => {
  const render = (reviewing: boolean) =>
    renderToStaticMarkup(<SnapshotBody reviewing={reviewing}>Saved snapshot</SnapshotBody>);
  const review = render(true);
  expect(review).toContain('role="region"');
  expect(review).toContain('aria-label="Snapshot details"');
  expect(review.toLowerCase()).toContain('tabindex="0"');
  expect(review).toContain("overflow-y-auto");
  expect(review).toContain("focus-visible:ring");
  expect(render(false).toLowerCase()).not.toContain("tabindex=");
});
