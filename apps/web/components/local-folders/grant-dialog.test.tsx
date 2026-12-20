import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { submitFolderIntent } from "./api";
import { buildFolderIntent, GrantFields, initialDraft } from "./grant-dialog";

const agentId = randomUUID(),
  ownerId = randomUUID(),
  deviceId = randomUUID(),
  organizationId = randomUUID();
const identity = {
  ownerId,
  deviceId,
  organizationId,
  ownerName: "Taylor",
  deviceName: "Laptop",
  agents: [{ agentId, name: "Atlas" }],
};
it("starts private and binds only a selected right to the shown requester and bot", () => {
  const draft = initialDraft();
  expect(buildFolderIntent(identity, draft)).toEqual({ kind: "choose", alias: "Project files" });
  const args = {
    identity,
    draft: { ...draft, share: true, agentId },
    setDraft: vi.fn(),
    allowIncrease: true,
    writeSupported: true,
  };
  const markup = renderToStaticMarkup(<GrantFields {...args} />);
  expect(markup).toContain("Search");
  expect(markup).toContain("snippets");
  expect(markup).toContain("Atlas");
  expect(markup).toContain("Taylor");
  expect(markup).toContain("Laptop");
  expect(markup.match(/type="checkbox"/g)).toHaveLength(4);
  expect(markup).not.toMatch(/type="checkbox"[^>]*checked/);
  expect(buildFolderIntent(identity, args.draft)).toBeNull();
  expect(buildFolderIntent(identity, { ...args.draft, rights: ["read"] })).toEqual({
    kind: "choose",
    alias: "Project files",
    grant: { agentId, requesterId: ownerId, rights: ["read"] },
  });
  expect(buildFolderIntent(identity, { ...args.draft, agentId: randomUUID(), rights: ["read"] })).toBeNull();
});
it("preserves Keep private without an eligible bot and cancels without registering", async () => {
  const draft = initialDraft();
  const markup = renderToStaticMarkup(
    <GrantFields
      identity={{ ...identity, agents: [] }}
      draft={draft}
      setDraft={vi.fn()}
      allowIncrease
      writeSupported
    />,
  );
  expect(markup).toContain("Keep private");
  expect(markup).not.toContain("Give a bot access");
  const chooseLocalFolder = vi.fn(async () => ({ kind: "refused" as const, code: "cancelled" as const }));
  const bridge = {
    chooseLocalFolder,
    localFolderDevice: async () => ({ ownerId, organizationId, deviceId, connected: true, local: [] }),
  };
  const intent = buildFolderIntent(identity, draft);
  if (!intent) throw Error();
  expect(await submitFolderIntent(identity, intent, bridge)).toMatchObject({ code: "cancelled" });
  expect(chooseLocalFolder).toHaveBeenCalledOnce();
  expect(await submitFolderIntent({ ...identity, ownerId: randomUUID() }, intent, bridge)).toMatchObject({
    kind: "refused",
  });
  expect(chooseLocalFolder).toHaveBeenCalledOnce();
  expect(await submitFolderIntent(identity, intent, null)).toMatchObject({ kind: "refused" });
});
it("blocks a drafted increase when a reservation starts, preserving reduction and revoke", () => {
  const grant = { agentId, requesterId: ownerId, rights: ["read", "list"] as ("read" | "list")[] };
  const folder = {
    alias: "Studio",
    deviceId,
    folderId: randomUUID(),
    revision: 2,
    writeSupported: true,
    online: true,
    pendingSync: false,
    grants: [grant],
  };
  const edit = { folder, grant };
  const draft = initialDraft(edit);
  expect(buildFolderIntent(identity, { ...draft, rights: ["read", "write"] }, edit, false)).toBeNull();
  expect(buildFolderIntent(identity, { ...draft, rights: ["read"] }, edit, false)).toMatchObject({
    grant: { rights: ["read"] },
  });
  expect(buildFolderIntent(identity, draft, { ...edit, revoke: true }, false)).toMatchObject({ grant: null });
});
