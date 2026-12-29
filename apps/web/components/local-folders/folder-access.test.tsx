import { randomUUID } from "node:crypto";
import type { FolderView } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { effectiveFolder, folderKey, refreshFolders, submitFolderIntent } from "./api";
import { FolderAccess, FolderGuide } from "./local-folders-panel";

vi.mock("@/lib/api", () => ({ api: { patch: vi.fn() } }));
const agentId = randomUUID(),
  ownerId = randomUUID(),
  deviceId = randomUUID(),
  organizationId = randomUUID(),
  folderId = randomUUID();
const identity = {
  ownerId,
  deviceId,
  organizationId,
  ownerName: "Taylor",
  deviceName: "Laptop",
  agents: [{ agentId, name: "Atlas" }],
};
const folder: FolderView = {
  folderId,
  alias: "Project files",
  deviceId,
  revision: 4,
  online: true,
  writeSupported: true,
  pendingSync: false,
  grants: [{ agentId, requesterId: ownerId, rights: ["read", "list"] }],
};
it("shows the intersection while the device is offline and keeps pending changes unavailable", () => {
  const device = {
    ownerId,
    organizationId,
    deviceId,
    connected: false,
    local: [
      {
        folderId,
        ready: true,
        pendingSync: true,
        revision: 4,
        grants: [{ agentId, requesterId: ownerId, rights: ["list" as const] }],
      },
    ],
  };
  const effective = effectiveFolder(folder, device);
  expect(effective.grants).toEqual(device.local[0]?.grants);
  expect(effective.online).toBe(false);
  const markup = renderToStaticMarkup(
    <FolderAccess identity={identity} folder={effective} onEdit={vi.fn()} allowIncrease={false} />,
  );
  expect(markup).toContain("Removed here. Waiting to sync.");
  expect(markup).toContain("Atlas");
  expect(markup).not.toContain("Read");
  expect(renderToStaticMarkup(<FolderGuide native={false} connected={false} />)).toContain(
    "Open Tandem on this computer",
  );
});
it("only removes rights through the browser and refuses a new grant", async () => {
  const intent = { kind: "manage" as const, folderId, agentId, revision: folder.revision, grant: null };
  vi.mocked(api.patch).mockResolvedValueOnce({ ...folder, grants: [], revision: 5, pendingSync: true });
  expect(await submitFolderIntent(identity, intent, null, folder)).toEqual({
    kind: "saved",
    folderId,
    revision: 5,
    pendingSync: true,
  });
  expect(api.patch).toHaveBeenCalledWith(
    `/api/v1/local-folders/${folderId}`,
    expect.objectContaining({ body: { agentId, rights: null, revision: 4 } }),
  );
  expect(
    await submitFolderIntent(
      identity,
      { ...intent, grant: { agentId, requesterId: ownerId, rights: ["write"] } },
      null,
      folder,
    ),
  ).toMatchObject({ kind: "refused" });
  expect(api.patch).toHaveBeenCalledOnce();
});
it("cancels all in-flight refreshes and scopes the cache to the current account and device", async () => {
  const qc = new QueryClient();
  const key = folderKey(identity);
  expect(key).not.toEqual(folderKey({ ...identity, ownerId: randomUUID() }));
  expect(key).not.toEqual(folderKey({ ...identity, organizationId: randomUUID() }));
  expect(key).not.toEqual(folderKey({ ...identity, deviceId: randomUUID() }));
  let aborted = false;
  const request = qc
    .fetchQuery({
      queryKey: key,
      queryFn: ({ signal }) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve("stale");
          }),
        ),
    })
    .catch(() => null);
  await refreshFolders(qc, identity);
  await request;
  expect(aborted).toBe(true);
  expect(qc.getQueryData(key)).toBeUndefined();
  qc.clear();
});
