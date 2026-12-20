import { PublicFileIssued, ShareFolders } from "@ocw/contracts";
import { expect, it } from "vitest";
import {
  enableLinks,
  exchange,
  issueLink,
  policyPath,
  publicBase,
  publicFixture,
  publicList,
  publicReview,
} from "../../testing-public-files";
import { makeNote, replaceNote, shareApi } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = publicFixture();
it("rechecks the full frozen set, exact policy revision, expiry, and owner without accepting a lookup as authority", async () => {
  const f = get(),
    { revision } = await enableLinks(f);
  const a = await makeNote(f.sam, "First.txt", "Published/", "A reviewed sentence.");
  const b = await makeNote(f.sam, "Second.txt", "Published/", "Another reviewed sentence.");
  const folders = ShareFolders.parse(await ok(f.sam.request("GET", `${shareApi}/folders`))).folders;
  const target = folders.find((row) => row.path === "Published/");
  if (!target) throw new Error("Missing folder");
  const folder = await publicReview(
    f.sam,
    {
      kind: "folder",
      folderId: target.id,
      generation: target.generation,
      items: [a, b].map((file) => ({ savedFileId: file.id, version: file.version })),
    },
    revision,
  );
  const pair = PublicFileIssued.parse(await ok(folder.issue()));
  const selected = (await publicList(f, pair.token)).items.find((row) => row.name === a.name)!;
  const read = () => exchange(f, { action: "download", itemId: selected.itemId, token: pair.token });
  expect((await read()).statusCode).toBe(200);
  const unavailable = await exchange(f, { action: "list", token: `pf1.${"A".repeat(43)}` });
  expect(unavailable.statusCode).toBe(404);
  const gone = async (token: string) => {
    const retired = await exchange(f, { action: "list", token });
    expect([retired.statusCode, retired.body]).toEqual([404, unavailable.body]);
  };
  await replaceNote(f.sam, b.id, b.version, "Changed only the other item.");
  expect((await read()).body).toBe(unavailable.body);
  await gone(pair.token);
  const direct = await issueLink(f, a, revision, 2);
  const end = (who: typeof f.sam) =>
    who.request("POST", `${publicBase}/revoke`, { linkId: direct.link.linkId });
  await publicList(f, direct.token);
  for (const actor of [f.eve, f.alex, f.victor]) expect((await end(actor)).status).toBe(404);
  for (let n = 0; n < 2; n++) expect((await end(f.sam)).status).toBe(200);
  await gone(direct.token);
  const old = await issueLink(f, a, revision, 2);
  await publicList(f, old.token);
  const narrowed = await enableLinks(f, 1);
  await gone(old.token);
  expect(
    (await f.victor.request("PUT", policyPath, { enabled: false, revision: narrowed.revision })).status,
  ).toBe(200);
  const again = await enableLinks(f);
  await gone(old.token);
  const expired = await issueLink(f, a, again.revision, 2);
  await f.su.query(
    "update app.public_file_links set created_at=now()-interval '3 hours',expires_at=now()-interval '1 hour' where id=$1",
    [expired.link.linkId],
  );
  await gone(expired.token);
  const current = await issueLink(f, a, again.revision, 2);
  await publicList(f, current.token);
  await ok(f.victor.request("POST", `/api/v1/members/${f.samId}/deactivate`, {}));
  await gone(current.token);
}, 120000);
