// node --test infra/fake-model/
// The fake forge (07.27-08, D-29, D-50): the archive downloads the skills import fetches through egress (the
// Gitea/Forgejo/Codeberg and GitLab shapes), the bodiless HEAD commit redirect, 404 for an unknown repository and the
// hostile archives (bomb, traversal, symlink) that prove the import's refusals.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { createFakeForge, FAKE_FORGE_COMMIT, FAKE_FORGE_REPOS } from "./fake-forge.mjs";

const MIB = 1024 * 1024;
const CENTRAL_HEADER = 0x02014b50;
const END_RECORD = 0x06054b50;

/** Reads the central directory of a ZIP (no zip64): one record per entry. */
function centralDirectory(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "end record present");
  assert.equal(zip.readUInt32LE(end), END_RECORD);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    assert.equal(zip.readUInt32LE(at), CENTRAL_HEADER, `central record ${i}`);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    entries.push({
      madeBy: zip.readUInt16LE(at + 4),
      method: zip.readUInt16LE(at + 10),
      compressedSize: zip.readUInt32LE(at + 20),
      size: zip.readUInt32LE(at + 24),
      externalAttributes: zip.readUInt32LE(at + 38),
      name: zip.subarray(at + 46, at + 46 + nameLength).toString("utf8"),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const names = (zip) => centralDirectory(zip).map((entry) => entry.name);

let server;
let base;
const forge = createFakeForge();

before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!forge(req, res, url)) {
      res.writeHead(418, { "content-type": "text/plain" });
      res.end("not the forge");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(
  () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
);
beforeEach(() => forge.reset());

const bytes = async (res) => Buffer.from(await res.arrayBuffer());

describe("fake forge (07.27-08)", () => {
  it("exports a fixed 40-hex commit and the repository table", () => {
    assert.match(FAKE_FORGE_COMMIT, /^[0-9a-f]{40}$/u);
    assert.deepEqual(
      { ...FAKE_FORGE_REPOS },
      {
        "acme/skills": "skills",
        "acme/one": "root",
        "hostile/bomb": "bomb",
        "hostile/traversal": "traversal",
        "hostile/symlink": "symlink",
      },
    );
  });

  it("GET /{o}/{r}/archive/{ref}.zip and /{o}/{r}/-/archive/{ref}/{r}-{ref}.zip serve the fixture skill archive built in memory", async () => {
    const gitea = await fetch(`${base}/acme/skills/archive/main.zip`);
    assert.equal(gitea.status, 200);
    assert.equal(gitea.headers.get("content-type"), "application/zip");
    const giteaZip = await bytes(gitea);
    const gitlab = await fetch(`${base}/acme/skills/-/archive/main/skills-main.zip`);
    assert.equal(gitlab.status, 200);
    assert.equal(gitlab.headers.get("content-type"), "application/zip");
    assert.deepEqual(await bytes(gitlab), giteaZip);

    const listed = names(giteaZip);
    for (const name of [
      "skills-main/skills/forge-alpha/SKILL.md",
      "skills-main/skills/forge-alpha/reference/notes.md",
      "skills-main/skills/forge-beta/SKILL.md",
    ])
      assert.ok(listed.includes(name), name);
    assert.ok(
      listed.every((name) => name.startsWith("skills-main/")),
      "one top folder",
    );
    const alpha = centralDirectory(giteaZip).find((e) => e.name.endsWith("forge-alpha/SKILL.md"));
    assert.ok(alpha.size > 0);

    const one = await fetch(`${base}/acme/one/archive/v1.0.zip`);
    assert.equal(one.status, 200);
    const oneNames = names(await bytes(one));
    assert.ok(oneNames.includes("one-v1.0/SKILL.md"), oneNames.join(","));
    assert.ok(oneNames.every((name) => name.startsWith("one-v1.0/")));
  });

  it("the GitLab shape refuses a file name that is not {r}-{ref}.zip", async () => {
    const res = await fetch(`${base}/acme/skills/-/archive/main/other-main.zip`);
    assert.equal(res.status, 404);
    await res.arrayBuffer();
  });

  it("HEAD /{o}/{r}/archive/{ref}.zip answers a bodiless redirect with a commit Location", async () => {
    const res = await fetch(`${base}/acme/skills/archive/main.zip`, { method: "HEAD", redirect: "manual" });
    assert.equal(res.status, 302);
    const length = res.headers.get("content-length");
    assert.ok(length === null || length === "0", `content-length ${length}`);
    assert.equal((await bytes(res)).length, 0);
    const location = res.headers.get("location");
    assert.equal(location, `/acme/skills/archive/${FAKE_FORGE_COMMIT}.zip`);

    const pinned = await fetch(`${base}${location}`);
    assert.equal(pinned.status, 200);
    assert.equal(pinned.headers.get("content-type"), "application/zip");
    const listed = names(await bytes(pinned));
    assert.ok(listed.includes(`skills-${FAKE_FORGE_COMMIT}/skills/forge-beta/SKILL.md`), listed.join(","));
  });

  it("a missing repo answers 404", async () => {
    const res = await fetch(`${base}/nobody/nothing/archive/main.zip`);
    assert.equal(res.status, 404);
    assert.match(res.headers.get("content-type") ?? "", /^text\/plain/u);
    assert.equal(await res.text(), "Not Found");
    const head = await fetch(`${base}/nobody/nothing/archive/main.zip`, {
      method: "HEAD",
      redirect: "manual",
    });
    assert.equal(head.status, 404);
    const gitlab = await fetch(`${base}/nobody/nothing/-/archive/main/nothing-main.zip`);
    assert.equal(gitlab.status, 404);
    await gitlab.arrayBuffer();
  });

  it("answers only GET and HEAD on its paths", async () => {
    const res = await fetch(`${base}/acme/skills/archive/main.zip`, { method: "POST", body: "x" });
    assert.equal(res.status, 405);
    await res.arrayBuffer();
  });

  it("/hostile/bomb, /hostile/traversal and /hostile/symlink serve the hostile archives", async () => {
    const bombRes = await fetch(`${base}/hostile/bomb`);
    assert.equal(bombRes.status, 200);
    assert.equal(bombRes.headers.get("content-type"), "application/zip");
    const bomb = await bytes(bombRes);
    const bombEntries = centralDirectory(bomb);
    assert.equal(bombEntries.length, 1);
    assert.equal(bombEntries[0].method, 8);
    assert.equal(bombEntries[0].size, 64 * MIB);
    assert.ok(bombEntries[0].compressedSize < MIB, `compressed ${bombEntries[0].compressedSize}`);
    assert.ok(bomb.length < MIB);

    const traversal = await bytes(await fetch(`${base}/hostile/traversal`));
    assert.ok(names(traversal).includes("../evil/SKILL.md"), names(traversal).join(","));

    const symlink = await bytes(await fetch(`${base}/hostile/symlink`));
    const link = centralDirectory(symlink).find((entry) => entry.name === "skills/a/link");
    assert.ok(link, names(symlink).join(","));
    assert.equal(link.madeBy >> 8, 0x03);
    assert.equal(link.externalAttributes >>> 16, 0o120777);
    assert.ok(names(symlink).includes("skills/a/SKILL.md"));

    const viaArchive = await fetch(`${base}/hostile/bomb/archive/main.zip`);
    assert.equal(viaArchive.status, 200);
    const archived = centralDirectory(await bytes(viaArchive));
    assert.equal(archived.length, 1);
    assert.equal(archived[0].size, 64 * MIB);

    const symlinkArchive = centralDirectory(
      await bytes(await fetch(`${base}/hostile/symlink/archive/main.zip`)),
    );
    const archivedLink = symlinkArchive.find((entry) => entry.name === "symlink-main/skills/a/link");
    assert.ok(archivedLink);
    assert.equal(archivedLink.externalAttributes >>> 16, 0o120777);

    const unknown = await fetch(`${base}/hostile/other`);
    assert.equal(unknown.status, 404);
    await unknown.arrayBuffer();
  });

  it("foreign paths are not answered; state() records method and path only; reset() empties it", async () => {
    for (const path of ["/v1/responses", "/mcp", "/registry/v0.1/servers", "/health", "/acme/skills"]) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 418, path);
      await res.arrayBuffer();
    }
    assert.deepEqual(forge.state(), { requests: [] });
    await (
      await fetch(`${base}/acme/skills/archive/main.zip`, { headers: { "x-probe": "secret" } })
    ).arrayBuffer();
    await fetch(`${base}/acme/skills/archive/main.zip`, { method: "HEAD", redirect: "manual" });
    assert.deepEqual(forge.state(), {
      requests: [
        { method: "GET", path: "/acme/skills/archive/main.zip" },
        { method: "HEAD", path: "/acme/skills/archive/main.zip" },
      ],
    });
    forge.reset();
    assert.deepEqual(forge.state(), { requests: [] });
  });
});
