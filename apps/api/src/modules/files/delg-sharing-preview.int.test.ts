import { SharedFile } from "@ocw/contracts";
import { expect, it } from "vitest";
import { incomingApi, makeNote, sendShare, shareApi, shareFile, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("serves only an isolated current iframe and expires its signed projection when a role changes or a grant ends", async () => {
  const f = get();
  const content = "<p>Member-only document</p>";
  const note = await makeNote(f.sam, "Summary.html", "", content);
  const grant = await sendShare(f.sam, shareFile(note, { kind: "person", id: f.alexId }, "editor"));
  const route = "/api/v1/files/preview-token";
  const ref = async () => SharedFile.parse((await ok(f.alex.request("GET", incomingApi))).items[0]).ref;
  const first = await ref();
  expect((await f.victor.request("POST", route, { ref: first })).status).toBe(404);
  const token = async () =>
    new URL(String((await ok(f.alex.request("POST", route, { ref: await ref() }))).url));
  const frame = (url: URL, mode = "iframe") =>
    f.stack.built.app.inject({
      method: "GET",
      url: url.pathname + url.search,
      headers: { "sec-fetch-dest": mode },
    });
  const link = await token();
  expect((await frame(link, "document")).statusCode).toBe(403);
  const current = await frame(link);
  expect(current.statusCode).toBe(200);
  expect(current.payload).toBe(content);
  expect(current.headers["content-security-policy"]).toContain("sandbox allow-scripts");
  expect(current.headers["content-security-policy"]).toContain("connect-src 'none'");
  expect(current.headers["cache-control"]).toContain("no-store");
  const reduced = await ok(f.sam.request("POST", `${shareApi}/narrow`, grant));
  expect((await frame(link)).statusCode).toBe(404);
  const next = await token();
  expect((await frame(next)).statusCode).toBe(200);
  await ok(f.sam.request("POST", `${shareApi}/revoke`, reduced));
  const gone = await frame(next);
  expect(gone.statusCode).toBe(404);
  expect(gone.payload).not.toContain(content);
  expect((await f.alex.request("POST", route, { ref: first })).status).toBe(404);
  const owner = new URL(
    String((await ok(f.sam.request("POST", route, { ref: { root: "saved", savedFileId: note.id } }))).url),
  );
  expect((await frame(owner)).payload).toBe(content);
}, 120000);
