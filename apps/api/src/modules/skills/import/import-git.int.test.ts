import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DEFAULT_CLONE_HOSTS } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeForge, FAKE_FORGE_COMMIT } from "../../../../../../infra/fake-model/fake-forge.mjs";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../../testing";
import { handleSkillImportParse } from "./service";

/**
 * 07.27-16 Task 3 (D-29, D-50; SKL-06; T-0727-16-S/-D): the Git import. A URL is checked before any request (its
 * shape, its host among the organization's allowed Git sites, the fixed forge table); the archive is downloaded only
 * through `lib/egress.ts` (pinned, size-capped, redirects never followed) from the fake forge on loopback, and read by
 * the same bounded child as a ZIP. Real PostgreSQL and Redis; the forge is `infra/fake-model/fake-forge.mjs`.
 *
 * The forge is `fake-forge.test` (an `OCW_EGRESS_TEST_HOSTS` name mapped to 127.0.0.1): an allowed Git site needs two
 * DNS labels (`CloneHostEntry`), so the bare compose name `fake-forge` could not be added to the list.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

const FORGE = "fake-forge.test";
const SAM = {
  name: "Sam Admin",
  email: "sam@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};

let stack: TestStack;
let server: Server;
let su: pg.Client;
let sam: TestClient;
let ana: TestClient;
let leo: TestClient;
let orgId: string;
let anaId: string;
let leoId: string;

const forge = createFakeForge();
/** Every request the loopback server saw (method and path), the wrapper's own routes included. */
const seen: { method: string; path: string }[] = [];

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const codeOf = (r: { body: Json | null }) => (r.body as { error?: { code?: string } } | null)?.error?.code;

async function joinAs(email: string, name: string): Promise<[TestClient, string]> {
  const inv = await ok(sam.request("POST", "/api/v1/invitations", { email, role: "developer" }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string];
}

async function freshDay(userId: string): Promise<void> {
  await su.query(
    "update app.skill_imports set created_at = created_at - interval '2 days' where owner_user_id = $1",
    [userId],
  );
}

const row = async (id: string) =>
  (await su.query("select * from app.skill_imports where id = $1", [id])).rows[0] as Json | undefined;

const importCount = async (userId: string) =>
  (await su.query("select count(*)::int as n from app.skill_imports where owner_user_id = $1", [userId]))
    .rows[0].n as number;

/** POST a Git import as Ana and run its parse job: the view once read. */
async function importGit(url: string, ref?: string): Promise<Json> {
  await freshDay(anaId);
  const created = await ok(
    ana.request("POST", "/api/v1/skill-imports", { source: "git", url, ...(ref ? { ref } : {}) }),
  );
  expect(Object.keys(created)).toEqual(["importId"]);
  expect((await row(created.importId))?.status).toBe("parsing");
  expect(await stack.built.core.jobs.drain("skill_import.parse")).toBe(1);
  return ok(ana.request("GET", `/api/v1/skill-imports/${created.importId}`));
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${FORGE}`);
    seen.push({ method: req.method ?? "GET", path: url.pathname });
    // The wrapper's own repository: HEAD answers, the archive GET answers a redirect to a real archive.
    if (url.pathname === "/moved/away/archive/HEAD.zip") {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": 0 });
        res.end();
        return;
      }
      res.writeHead(302, { location: "/acme/skills/archive/HEAD.zip", "content-length": 0 });
      res.end();
      return;
    }
    if (forge(req, res, url)) return;
    res.writeHead(404, { "content-length": 0 });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  stack = await startTestStack({
    env: {
      OCW_MODEL_PROVIDER: "mock",
      OCW_EGRESS_TEST_HOSTS: `${FORGE}=127.0.0.1`,
      OCW_SKILL_FORGE_TEST_ORIGINS: `${FORGE}=http://${FORGE}:${port}`,
    },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  sam = new TestClient(stack.baseUrl);
  const setup = await ok(sam.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...SAM }));
  orgId = setup.organization.id;
  [ana, anaId] = await joinAs("ana@example.test", "Ana García");

  // The admin adds the forge to the organization's allowed Git sites (the 07.22 Work Zone policy).
  await ok(
    sam.request("PUT", "/api/v1/work-zone-policy", {
      allowedCloneHosts: ["github.com", "bitbucket.org", FORGE],
    }),
  );

  // Leo: an admin of another organization, which never chose its Git sites (the four defaults).
  [, leoId] = await joinAs("leo@example.test", "Leo Other");
  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other Org', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
  await su.query("update auth.member set organization_id = $1, role = 'admin' where user_id = $2", [
    orgB,
    leoId,
  ]);
  await su.query("update app.org_members set organization_id = $1, role = 'admin' where user_id = $2", [
    orgB,
    leoId,
  ]);
  await su.query("delete from auth.session where user_id = $1", [leoId]);
  leo = new TestClient(stack.baseUrl);
  await ok(
    leo.request("POST", "/api/auth/sign-in/email", {
      email: "leo@example.test",
      password: "another-long-password",
    }),
  );
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

beforeEach(() => {
  seen.length = 0;
  forge.reset();
});

describe("the Git import (D-29, D-50)", () => {
  it("an allowed forge's repository is downloaded through egress (HEAD for the commit, then the archive) into a ready preview", async () => {
    const view = await importGit(`https://${FORGE}/acme/skills`);
    expect(view.status).toBe("ready");
    expect(view.source).toBe("git");
    expect(view.origin).toEqual({ host: FORGE, path: "acme/skills", ref: "HEAD", commit: FAKE_FORGE_COMMIT });
    expect(view.skills.map((s: Json) => s.name)).toEqual(["forge-alpha", "forge-beta"]);
    expect(view.skills.map((s: Json) => s.status)).toEqual(["ok", "ok"]);
    expect(view.skills[0]).toMatchObject({ folder: "forge-alpha", fileCount: 2 });
    expect(view.previewHash).toMatch(/^[0-9a-f]{64}$/);
    // HEAD first (the commit read from its Location, never requested), then the archive itself.
    expect(forge.state().requests).toEqual([
      { method: "HEAD", path: "/acme/skills/archive/HEAD.zip" },
      { method: "GET", path: "/acme/skills/archive/HEAD.zip" },
    ]);
    const stored = await row(view.id);
    expect(stored?.url).toBe(`https://${FORGE}/acme/skills`);
    expect(stored?.ref).toBe("HEAD");
    expect(stored?.commit).toBe(FAKE_FORGE_COMMIT);
    expect(stored?.raw_object_key).toBeNull();
  });

  it("a host outside the allowed Git sites is 422 host_not_allowed with the list, before any request and with no row", async () => {
    const before = await importCount(anaId);
    const res = await ana.request("POST", "/api/v1/skill-imports", {
      source: "git",
      url: "https://not-allowed.example/acme/skills",
    });
    expect(res.status).toBe(422);
    expect(codeOf(res)).toBe("host_not_allowed");
    expect((res.body as Json | null)?.error?.details).toEqual({
      allowedHosts: ["github.com", "bitbucket.org", FORGE],
    });
    expect(await importCount(anaId)).toBe(before);
    expect(seen).toEqual([]);
  });

  it("an allowed site outside the forge table is 422 forge_unsupported; a URL of the wrong shape is 422 url_invalid", async () => {
    const before = await importCount(anaId);
    const bitbucket = await ana.request("POST", "/api/v1/skill-imports", {
      source: "git",
      url: "https://bitbucket.org/acme/skills",
    });
    expect(bitbucket.status).toBe(422);
    expect(codeOf(bitbucket)).toBe("forge_unsupported");
    for (const url of [
      `http://${FORGE}/acme/skills`,
      `https://user:secret@${FORGE}/acme/skills`,
      `https://${FORGE}/acme/skills?ref=main`,
      `https://${FORGE}/acme`,
      `https://${FORGE}:8443/acme/skills`,
    ]) {
      const res = await ana.request("POST", "/api/v1/skill-imports", { source: "git", url });
      expect(res.status, url).toBe(422);
      expect(codeOf(res), url).toBe("url_invalid");
    }
    const badRef = await ana.request("POST", "/api/v1/skill-imports", {
      source: "git",
      url: `https://${FORGE}/acme/skills`,
      ref: "../main",
    });
    expect(codeOf(badRef)).toBe("url_invalid");
    expect(await importCount(anaId)).toBe(before);
    expect(seen).toEqual([]);
  });

  it("a redirect from the archive URL is repo_unavailable, and its Location is never requested", async () => {
    const view = await importGit(`https://${FORGE}/moved/away`);
    expect(view.status).toBe("failed");
    expect(view.refusal).toBe("repo_unavailable");
    expect(view.skills).toEqual([]);
    expect(seen).toEqual([
      { method: "HEAD", path: "/moved/away/archive/HEAD.zip" },
      { method: "GET", path: "/moved/away/archive/HEAD.zip" },
    ]);
  });

  it("a repository the forge does not have is repo_unavailable", async () => {
    const view = await importGit(`https://${FORGE}/nobody/nothing`);
    expect(view.status).toBe("failed");
    expect(view.refusal).toBe("repo_unavailable");
    expect(view.previewHash).toBeNull();
  });

  it("an archive over the server's import limit is too_large (the egress cap ends the download)", async () => {
    await freshDay(anaId);
    const created = await ok(
      ana.request("POST", "/api/v1/skill-imports", { source: "git", url: `https://${FORGE}/acme/skills` }),
    );
    const core = stack.built.core;
    await handleSkillImportParse({ ...core, env: { ...core.env, skillImportMaxBytes: 256 } }, null, {
      organizationId: orgId,
      importId: created.importId,
      ownerUserId: anaId,
    });
    // The queued job finds the import no longer parsing and does nothing.
    await core.jobs.drain("skill_import.parse");
    const view = await ok(ana.request("GET", `/api/v1/skill-imports/${created.importId}`));
    expect(view.status).toBe("failed");
    expect(view.refusal).toBe("too_large");
  });

  it("hostile repositories are refused by the child: a symlink or a traversal is unsafe_archive; the honest bomb is never inflated", async () => {
    // The forge's bomb declares its 64 MiB truthfully: the child (07.27-05) gives its skill the problem `entry` from
    // the directory alone and never inflates it, so the preview lists one blocked skill with nothing stored. A bomb
    // that lies about its size is `zip_bomb` (service.int.test.ts).
    const bomb = await importGit(`https://${FORGE}/hostile/bomb`);
    expect(bomb.status).toBe("ready");
    expect(bomb.skills).toHaveLength(1);
    expect(bomb.skills[0]).toMatchObject({ status: "blocked", blockedBy: { kind: "limits" }, fileCount: 0 });
    expect(
      (
        await su.query(
          "select count(*)::int as n from app.skill_import_files f join app.skill_import_items i on i.id = f.item_id where i.import_id = $1",
          [bomb.id],
        )
      ).rows[0].n,
    ).toBe(0);
    const symlink = await importGit(`https://${FORGE}/hostile/symlink`);
    expect(symlink.status).toBe("failed");
    expect(symlink.refusal).toBe("unsafe_archive");
    const traversal = await importGit(`https://${FORGE}/hostile/traversal`);
    expect(traversal.status).toBe("failed");
    expect(traversal.refusal).toBe("unsafe_archive");
  });

  it("the parse job checks the allowed sites again: a site removed after the request is host_not_allowed, never downloaded", async () => {
    await freshDay(anaId);
    const created = await ok(
      ana.request("POST", "/api/v1/skill-imports", { source: "git", url: `https://${FORGE}/acme/skills` }),
    );
    await ok(sam.request("PUT", "/api/v1/work-zone-policy", { allowedCloneHosts: ["github.com"] }));
    try {
      expect(await stack.built.core.jobs.drain("skill_import.parse")).toBe(1);
      const view = await ok(ana.request("GET", `/api/v1/skill-imports/${created.importId}`));
      expect(view.status).toBe("failed");
      expect(view.refusal).toBe("host_not_allowed");
      expect(seen).toEqual([]);
    } finally {
      await ok(
        sam.request("PUT", "/api/v1/work-zone-policy", {
          allowedCloneHosts: ["github.com", "bitbucket.org", FORGE],
        }),
      );
    }
  });

  it("another organization that never allowed the forge gets host_not_allowed with its own (default) sites", async () => {
    await freshDay(leoId);
    const res = await leo.request("POST", "/api/v1/skill-imports", {
      source: "git",
      url: `https://${FORGE}/acme/skills`,
    });
    expect(res.status).toBe(422);
    expect(codeOf(res)).toBe("host_not_allowed");
    expect((res.body as Json | null)?.error?.details).toEqual({ allowedHosts: [...DEFAULT_CLONE_HOSTS] });
    expect(await importCount(leoId)).toBe(0);
    expect(seen).toEqual([]);
  });

  it("nothing in the stored import names a credential, a query or an absolute path, and no audit row is written", async () => {
    const rows = (
      await su.query(
        "select url, ref, commit from app.skill_imports where owner_user_id = $1 and source = 'git'",
        [anaId],
      )
    ).rows as Json[];
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.url).toMatch(/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/);
    }
    const audits = await su.query(
      "select count(*)::int as n from app.audit_events where organization_id = $1 and action like 'skill%'",
      [orgId],
    );
    expect(audits.rows[0].n).toBe(0);
  });
});
