import { CreateWorkSessionRequest, type Project, type ScratchBlock } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { FolderSurfaceBody } from "./new-session/folder-chip";
import { buildCreateRequest, scratchChoices, whereOptions } from "./new-session/model";
import { ScratchChangesState, ScratchExpiryStrip, scratchDays, ThreadResetLine } from "./scratch";

const first = "01010101-1111-4111-8111-111111111111",
  second = "01010101-1111-4111-8111-111111111112";
const device = { id: first, name: "Autofy server", online: true, supported: true, full: false };
const block: ScratchBlock = {
  live: 2,
  cap: 5,
  days: 14,
  devices: [
    device,
    { ...device, id: second, name: "Beta server" },
    { ...device, id: "old", supported: false },
  ],
};
const repo: Project = {
  id: "folder",
  name: "My project",
  deviceId: "mine",
  deviceName: "My laptop",
  deviceOnline: true,
  available: true,
  gitRemote: null,
  defaultBranch: null,
  createdAt: "2026-10-10T00:00:00Z",
};
const surface = (scratch?: ScratchBlock) =>
  renderToStaticMarkup(
    <FolderSurfaceBody
      folders={[repo, ...scratchChoices(scratch)]}
      scratch={scratch}
      devices={[]}
      meId="ana"
      selectedId={"scratch:" + first}
      onSelect={() => {}}
      worktree
      onWorktreeChange={() => {}}
      canCreate={false}
      onNewProject={() => {}}
      query=""
      onQueryChange={() => {}}
    />,
  );
it("No project comes first only for a supported server and hides the worktree choice", () => {
  expect(surface()).not.toContain("folder-no-project");
  expect(surface({ ...block, devices: [{ ...device, supported: false }] })).not.toContain(
    "folder-no-project",
  );
  const html = surface(block);
  expect(html).toContain("Temporary folder on Autofy server · kept 14 days");
  expect(html.indexOf("folder-no-project")).toBeLessThan(html.indexOf("folder-option"));
  expect(html).not.toContain("separate-copy");
  expect(surface({ ...block, live: 5 })).toContain("You have 5 temporary sessions");
  expect(surface({ ...block, devices: [{ ...device, online: false }] })).toContain(
    "Autofy server is offline",
  );
});
it("only lists eligible servers under Where and sends their ids in the private start", () => {
  const folders = scratchChoices(block);
  expect(whereOptions(folders[0]!, [repo, ...folders], [], undefined).map((o) => o.deviceId)).toEqual([
    first,
    second,
  ]);
  expect(
    CreateWorkSessionRequest.parse(
      buildCreateRequest({
        folder: folders[1]!,
        runtime: "codex",
        mode: "default",
        remember: true,
        worktree: true,
        audience: null,
        model: "default",
        effort: "default",
        prompt: "First idea",
      }),
    ),
  ).toEqual({
    scratch: { deviceId: second },
    runtime: "codex",
    permissionMode: "default",
    worktree: false,
    prompt: "First idea",
  });
});
it("describes the real deletion date and explicitly says when the runtime changed threads", () => {
  const end = "2026-12-30T00:00:00.000Z";
  expect(scratchDays(end, Date.parse("2026-12-28T01:00:00Z"))).toBe(2);
  expect(scratchDays(end, Date.parse("2027-01-01T00:00:00Z"))).toBe(0);
  expect(
    renderToStaticMarkup(
      <ScratchExpiryStrip expiresAt={end} now={Date.parse("2026-12-28T01:00:00Z")} onConvert={() => {}} />,
    ),
  ).toContain("Convert it to a project to keep it");
  expect(
    renderToStaticMarkup(
      <ScratchExpiryStrip expiresAt={end} now={Date.parse("2026-12-12T01:00:00Z")} onConvert={() => {}} />,
    ),
  ).toBe("");
  expect(renderToStaticMarkup(<ScratchChangesState onConvert={() => {}} />)).toContain("Convert to project");
  expect(renderToStaticMarkup(<ThreadResetLine projectName="Web" runtime="claude-code" />)).toContain(
    "Claude Code",
  );
});
