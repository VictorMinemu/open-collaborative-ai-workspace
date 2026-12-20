import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finishFixtureTurns, type TestClient } from "../../testing";
import {
  type CanarySkills,
  fails,
  type Json,
  ok,
  type Res,
  type SkillsStack,
  seedCanarySkills,
  seedSkill,
  skillMd,
  startSkillsStack,
} from "../../testing-skills";
import { TEST_BUCKET } from "../../testing-storage";

/**
 * 07.27-26 Task 2 (SKL-03, SKL-01; D-02, D-04, D-08, D-12, D-28, D-33, D-59; UI-SPEC R5, § 2.4, § 2.5, U-7, U-36): a
 * maintainer's server-held working copy. Edits never touch a version; each maintainer has her own copy (owner-only
 * rows); Save version turns the copy into one immutable, scanned version; a base that moved answers 409 with the
 * files changed on both sides, resolved per file (Keep mine / Use theirs); binaries go to Garage under an id-only key
 * and are checked when saved; Load draft puts an agent's update draft into the copy. Real PostgreSQL, Redis, pg-boss
 * and Garage; drafts staged through the real cell route.
 *
 * Cast (`startSkillsStack`): Sam (admin), Ana and Mia (standard, Sales; Mia edits Ana's skills through an `edit`
 * share), Lia (lead of Sales), Leo (organization B). Nova is Ana's personal agent.
 */

const CELL_TOKEN = "ocw-test-cell-token-skills-working-0123456789abcd";
const DESCRIPTION = "How we write to suppliers.";
const TONE = "Warm, short.\n";
const NOTES = "Root notes.\n";
const SECRET = ["AKIA", "Q7LM2NP9RT4VX8BC"].join("");
const MIB = 1_048_576;

let s: SkillsStack;
let canary: CanarySkills;
let novaId: string;
let chatId: string;

const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const api = (who: TestClient, method: string, path: string, body?: unknown) =>
  who.request(method, `/api/v1/skills${path}`, body) as Promise<Res>;
const view = (who: TestClient, id: string) => api(who, "GET", `/${id}/working`);
const put = (who: TestClient, id: string, path: string, text: string, baseSha: string | null) =>
  api(who, "PUT", `/${id}/working/files/${path}`, { text, baseSha });
const del = (who: TestClient, id: string, path: string) => api(who, "DELETE", `/${id}/working/files/${path}`);
const save = (who: TestClient, id: string, bump: string, changelog: string) =>
  api(who, "POST", `/${id}/working/save`, { bump, changelog });
const upload = (who: TestClient, id: string, path: string, bytes: Uint8Array, declared = sha(bytes)) =>
  api(who, "POST", `/${id}/working/upload`, {
    path,
    bytes: bytes.byteLength,
    contentType: "image/png",
    sha256: declared,
  });

async function putObject(answer: Json, bytes: Uint8Array): Promise<void> {
  const res = await fetch(answer.uploadUrl as string, {
    method: "PUT",
    headers: answer.headers as Record<string, string>,
    body: bytes,
  });
  expect(res.ok, await res.text()).toBe(true);
}

const md = (name: string, body: string) => skillMd({ name, description: DESCRIPTION, body });

/** Ana's personal skill v1 (`SKILL.md`, `references/tone.md`, `notes.md`), Mia its `edit` grantee. */
async function anaSkill(name: string, extra: { path: string; text: string }[] = []) {
  const seeded = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.anaId,
    scope: "personal",
    name,
    title: name,
    description: DESCRIPTION,
    files: [
      { path: "SKILL.md", text: md(name, `# ${name}\n\nBe brief.\n`) },
      { path: "references/tone.md", text: TONE },
      { path: "notes.md", text: NOTES },
      ...extra,
    ],
    install: { subject: "user", subjectId: s.anaId, mandatory: false },
  });
  await s.su.query(
    `insert into app.skill_shares (organization_id, skill_id, grantee_user_id, access, shared_by)
     values ($1, $2, $3, 'edit', $4)`,
    [s.orgA, seeded.skillId, s.miaId, s.anaId],
  );
  return seeded;
}

const versionsOf = (skillId: string) =>
  q(
    "select id, seq, semver, changelog, origin, author_user_id, outside_content, file_count from app.skill_versions where skill_id = $1 order by seq",
    [skillId],
  );
const filesOf = async (versionId: string) =>
  q(
    'select path, kind, text, object_key, bytes, sha256 from app.skill_files where version_id = $1 order by path collate "C"',
    [versionId],
  );
const copyRowsOf = (skillId: string, owner: string) =>
  q(
    `select f.path, f.change, f.text from app.skill_working_files f
       join app.skill_working_copies c on c.id = f.working_copy_id
      where c.skill_id = $1 and c.owner_user_id = $2 order by f.path collate "C"`,
    [skillId, owner],
  );

async function cell(path: string, body: unknown): Promise<Res> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

/** Nova stages an update draft of `skillId` for Ana through the real cell route, after outside content if `tainted`. */
async function stageUpdateDraft(skillId: string, name: string, body: string, tainted: boolean) {
  await s.su.query("delete from app.agent_usage_daily");
  await finishFixtureTurns(s.stack, s.su, chatId);
  const msg = await ok(
    s.ana.request("POST", `/api/v1/conversations/${chatId}/messages`, {
      body: `update the skill ${randomUUID().slice(0, 6)}`,
    }) as Promise<Res>,
  );
  const turn = (
    await q(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
      [`cell:${s.orgA}`, msg.id],
    )
  )[0]!.payload as Json;
  if (tainted)
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [turn.eventId]);
  const res = await cell("/skills/draft", {
    eventId: turn.eventId,
    skillId,
    name,
    description: DESCRIPTION,
    body,
    files: [
      { path: "references/tone.md", text: TONE },
      { path: "notes.md", text: NOTES },
    ],
    changelog: "Nova's rewrite",
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
  return res.body as { draftId: string; messageId: string };
}

beforeAll(async () => {
  s = await startSkillsStack({ storage: true, env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  canary = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
  const nova = await ok(s.ana.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id;
  expect((await cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  chatId = (
    await ok(
      s.ana.request("POST", `/api/v1/agents/${novaId}/chats`, {
        body: "Let's improve my skills",
      }) as Promise<Res>,
    )
  ).chat.id;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("edits go to the person's own working copy (D-59, U-7)", () => {
  it("PUT a file with baseSha changes only Ana's working copy; Mia (an editor) has her own", async () => {
    const skill = await anaSkill("edit-copy");
    const id = skill.skillId;
    const res = await put(s.ana, id, "references/tone.md", "Warm, very short.\n", sha(TONE));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const mine = await ok(view(s.ana, id));
    expect(mine).toEqual({
      skillId: id,
      base: { seq: 1, version: "1.0.0" },
      draftId: null,
      files: [
        {
          path: "references/tone.md",
          change: "modified",
          kind: "text",
          bytes: 18,
          sha256: sha("Warm, very short.\n"),
          conflict: false,
        },
      ],
      updatedAt: expect.any(String),
    });
    expect(res.body).toEqual(mine);

    // Plan 11's read of the working tree serves Ana's text; version 1 is untouched.
    const file = await ok(api(s.ana, "GET", `/${id}/versions/working/files/references/tone.md`));
    expect(file.text).toBe("Warm, very short.\n");
    expect((await filesOf(skill.versionId)).find((f) => f.path === "references/tone.md")?.text).toBe(TONE);
    expect(await versionsOf(id)).toHaveLength(1);

    // Mia, an editor, has no change of her own; her edit never touches Ana's rows.
    expect((await ok(view(s.mia, id))).files).toEqual([]);
    expect((await put(s.mia, id, "references/tone.md", "Mia's tone.\n", sha(TONE))).status).toBe(200);
    expect(await copyRowsOf(id, s.anaId)).toEqual([
      { path: "references/tone.md", change: "modified", text: "Warm, very short.\n" },
    ]);
    expect(await copyRowsOf(id, s.miaId)).toEqual([
      { path: "references/tone.md", change: "modified", text: "Mia's tone.\n" },
    ]);

    // A stale baseSha names that path.
    const stale = await fails(
      put(s.ana, id, "references/tone.md", "Other.\n", sha(TONE)),
      409,
      "skill_base_moved",
    );
    expect(stale.error.details).toEqual({
      code: "skill_base_moved",
      current: { seq: 1, version: "1.0.0" },
      conflicts: ["references/tone.md"],
    });

    // Size, secrets and the frontmatter are checked on every write; nothing is kept.
    await fails(put(s.ana, id, "references/big.md", "a".repeat(262_145), null), 400, "skill_invalid");
    const leak = await fails(
      put(s.ana, id, "references/keys.md", `Intro\nUse ${SECRET} here.\n`, null),
      422,
      "skill_blocked",
    );
    expect(leak.error.details).toEqual({
      findings: [{ code: "secret", path: "references/keys.md", line: 2 }],
    });
    expect(JSON.stringify(leak)).not.toContain(SECRET.slice(4));
    const noDescription = await fails(
      put(
        s.ana,
        id,
        "SKILL.md",
        "---\nname: edit-copy\n---\n\n# Body\n",
        sha(md("edit-copy", "# edit-copy\n\nBe brief.\n")),
      ),
      422,
      "skill_invalid",
    );
    expect(noDescription.error.details).toMatchObject({ path: "SKILL.md", problem: "missing_description" });
    const renamed = await fails(
      put(
        s.ana,
        id,
        "SKILL.md",
        md("another-name", "# Body\n"),
        sha(md("edit-copy", "# edit-copy\n\nBe brief.\n")),
      ),
      422,
      "skill_invalid",
    );
    expect(renamed.error.details).toEqual({ path: "SKILL.md", line: 2, problem: "invalid_name" });
    expect(await copyRowsOf(id, s.anaId)).toHaveLength(1);
  });
});

describe("Save version (D-04, D-08, D-28)", () => {
  it("Save version turns every change into one version with one changelog and the chosen bump", async () => {
    const skill = await anaSkill("save-one");
    const id = skill.skillId;
    const v1Md = md("save-one", "# save-one\n\nBe brief.\n");
    await ok(put(s.ana, id, "SKILL.md", md("save-one", "# save-one\n\nBe briefer.\n"), sha(v1Md)));
    await ok(put(s.ana, id, "references/tone.md", "Warmer.\n", sha(TONE)));
    await ok(put(s.ana, id, "references/new.md", "A new reference.\n", null));
    expect((await ok(view(s.ana, id))).files.map((f: Json) => [f.path, f.change])).toEqual([
      ["SKILL.md", "modified"],
      ["references/new.md", "added"],
      ["references/tone.md", "modified"],
    ]);

    await fails(save(s.ana, id, "minor", "ab"), 400, "skill_invalid");
    await fails(
      api(s.ana, "POST", `/${id}/working/save`, { bump: "huge", changelog: "Bigger" }),
      400,
      "skill_invalid",
    );
    const saved = await api(s.ana, "POST", `/${id}/working/save`, {
      bump: "minor",
      changelog: "Shorter follow-up rule",
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body).toEqual({ seq: 2, version: "1.1.0" });

    const versions = await versionsOf(id);
    expect(versions).toHaveLength(2);
    const v2 = versions[1]!;
    expect(v2).toMatchObject({
      seq: 2,
      semver: "1.1.0",
      changelog: "Shorter follow-up rule",
      origin: "editor",
      author_user_id: s.anaId,
      outside_content: false,
      file_count: 4,
    });
    const files = await filesOf(v2.id);
    expect(files.map((f) => [f.path, f.text])).toEqual([
      ["SKILL.md", md("save-one", "# save-one\n\nBe briefer.\n")],
      ["notes.md", NOTES],
      ["references/new.md", "A new reference.\n"],
      ["references/tone.md", "Warmer.\n"],
    ]);
    expect((await q("select stable_version_id from app.skills where id = $1", [id]))[0]).toEqual({
      stable_version_id: v2.id,
    });
    expect(await copyRowsOf(id, s.anaId)).toEqual([]);
    expect(await ok(view(s.ana, id))).toMatchObject({ base: { seq: 2, version: "1.1.0" }, files: [] });

    // One audited version (ids and counts only) and one frame for each maintainer.
    const audits = await q(
      "select metadata from app.audit_events where action = 'skill.version_created' and resource_id = $1",
      [id],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({ skillId: id, versionId: v2.id, seq: 2, origin: "editor" });
    expect(JSON.stringify(audits)).not.toContain("brief");
    for (const user of [s.anaId, s.miaId]) {
      const frames = await q(
        "select payload from app.stream_events where stream_id = $1 and type = 'skill.updated' and payload->>'skillId' = $2",
        [`user:${user}`, id],
      );
      expect(frames, user).toHaveLength(1);
    }
    expect(
      await q("select 1 from app.stream_events where stream_id = $1 and payload->>'skillId' = $2", [
        `user:${s.samId}`,
        id,
      ]),
    ).toEqual([]);

    // Nothing to save.
    await fails(save(s.ana, id, "patch", "Nothing at all"), 400, "skill_invalid");
  });

  it("the 201st version answers skill_version_cap and writes nothing", async () => {
    const skill = await anaSkill("capped");
    const id = skill.skillId;
    await s.su.query(
      `insert into app.skill_versions
         (organization_id, skill_id, seq, semver, changelog, manifest_sha256, frontmatter, author_user_id, origin,
          outside_content, scan, file_count, bytes)
       select v.organization_id, v.skill_id, g, '1.' || g || '.0', 'Filler version', encode(sha256(('v' || g)::bytea), 'hex'),
              v.frontmatter, v.author_user_id, 'editor', false, '[]'::jsonb, v.file_count, v.bytes
         from app.skill_versions v, generate_series(2, 200) g where v.id = $1`,
      [skill.versionId],
    );
    await s.su.query(
      `insert into app.skill_files (organization_id, version_id, path, kind, text, object_key, bytes, sha256)
       select f.organization_id, v.id, f.path, f.kind, f.text, f.object_key, f.bytes, f.sha256
         from app.skill_files f, app.skill_versions v
        where f.version_id = $1 and v.skill_id = $2 and v.seq > 1`,
      [skill.versionId, id],
    );
    await ok(put(s.ana, id, "references/tone.md", "Capped.\n", sha(TONE)));
    expect((await ok(view(s.ana, id))).base).toEqual({ seq: 200, version: "1.200.0" });
    await fails(save(s.ana, id, "patch", "One too many"), 409, "skill_version_cap");
    expect(await versionsOf(id)).toHaveLength(200);
    expect(await copyRowsOf(id, s.anaId)).toHaveLength(1);
  });

  it("Lia's save of a team skill makes a candidate and leaves stable", async () => {
    const id = canary.team.skillId;
    const before = (await q("select stable_version_id from app.skills where id = $1", [id]))[0]!;
    const current = (await filesOf(canary.team.versionId)).find((f) => f.path === "SKILL.md")!;
    await ok(put(s.lia, id, "SKILL.md", `${current.text}\nOne more rule.\n`, current.sha256));
    expect((await ok(save(s.lia, id, "patch", "One more rule"), 201)).seq).toBe(2);
    const v2 = (await versionsOf(id))[1]!;
    expect(v2).toMatchObject({ seq: 2, semver: "1.0.1", author_user_id: s.liaId });
    expect(
      (await q("select stable_version_id, candidate_version_id from app.skills where id = $1", [id]))[0],
    ).toEqual({
      stable_version_id: before.stable_version_id,
      candidate_version_id: v2.id,
    });
    // A reader who does not maintain it has no working copy.
    await fails(view(s.mia, id), 403, "skill_not_maintainer");
    await fails(put(s.mia, id, "SKILL.md", "x", null), 403, "skill_not_maintainer");
  });
});

describe("a base that moved (D-59, U-36)", () => {
  it("a base that moved answers 409 skill_base_moved with conflicting paths", async () => {
    const skill = await anaSkill("both-edit");
    const id = skill.skillId;
    await ok(put(s.ana, id, "references/tone.md", "Ana's tone.\n", sha(TONE)));
    await ok(put(s.mia, id, "references/tone.md", "Mia's tone.\n", sha(TONE)));
    await ok(put(s.mia, id, "notes.md", "Mia's notes.\n", sha(NOTES)));
    expect(await ok(save(s.ana, id, "patch", "Ana's tone"), 201)).toEqual({ seq: 2, version: "1.0.1" });

    const moved = await fails(save(s.mia, id, "patch", "Mia's tone"), 409, "skill_base_moved");
    expect(moved.error.details).toEqual({
      code: "skill_base_moved",
      current: { seq: 2, version: "1.0.1" },
      conflicts: ["references/tone.md"],
    });
    const rebased = await ok(view(s.mia, id));
    expect(rebased.base).toEqual({ seq: 2, version: "1.0.1" });
    expect(rebased.files.map((f: Json) => [f.path, f.change, f.conflict])).toEqual([
      ["notes.md", "modified", false],
      ["references/tone.md", "modified", true],
    ]);
    expect(await versionsOf(id)).toHaveLength(2);
    // Still in conflict: Save version is refused again.
    await fails(save(s.mia, id, "patch", "Mia's tone"), 409, "skill_base_moved");

    // Keep mine: her text on top of the version saved meanwhile.
    await ok(put(s.mia, id, "references/tone.md", "Mia's tone.\n", sha("Ana's tone.\n")));
    expect((await ok(view(s.mia, id))).files.every((f: Json) => f.conflict === false)).toBe(true);
    expect(await ok(save(s.mia, id, "patch", "Mia's tone"), 201)).toEqual({ seq: 3, version: "1.0.2" });
    const v3 = (await versionsOf(id))[2]!;
    const v3Files = await filesOf(v3.id);
    expect(v3Files.find((f) => f.path === "references/tone.md")?.text).toBe("Mia's tone.\n");
    expect(v3Files.find((f) => f.path === "notes.md")?.text).toBe("Mia's notes.\n");

    // Use theirs: the row equals the base and is dropped.
    await ok(put(s.ana, id, "references/tone.md", "Ana again.\n", sha("Mia's tone.\n")));
    await ok(put(s.mia, id, "references/tone.md", "Mia again.\n", sha("Mia's tone.\n")));
    await ok(save(s.ana, id, "patch", "Ana again"), 201);
    await fails(save(s.mia, id, "patch", "Mia again"), 409, "skill_base_moved");
    await ok(put(s.mia, id, "references/tone.md", "Ana again.\n", sha("Ana again.\n")));
    expect((await ok(view(s.mia, id))).files).toEqual([]);
    await fails(save(s.mia, id, "patch", "Nothing left"), 400, "skill_invalid");
  });

  it("files changed only by the maintainer move onto the new base silently", async () => {
    const skill = await anaSkill("silent-rebase");
    const id = skill.skillId;
    await ok(put(s.ana, id, "references/tone.md", "Ana's tone.\n", sha(TONE)));
    await ok(put(s.mia, id, "notes.md", "Mia's notes.\n", sha(NOTES)));
    await ok(save(s.ana, id, "patch", "Ana's tone"), 201);
    expect(await ok(save(s.mia, id, "minor", "Mia's notes"), 201)).toEqual({ seq: 3, version: "1.1.0" });
    const v3Files = await filesOf((await versionsOf(id))[2]!.id);
    expect(v3Files.find((f) => f.path === "references/tone.md")?.text).toBe("Ana's tone.\n");
    expect(v3Files.find((f) => f.path === "notes.md")?.text).toBe("Mia's notes.\n");
  });
});

describe("binaries (D-02, D-28)", () => {
  it("a binary upload goes through a presigned URL into Garage under an id-only key", async () => {
    const skill = await anaSkill("with-logo");
    const id = skill.skillId;
    const logo = new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...randomBytes(2048)]);
    const answer = await ok(upload(s.ana, id, "assets/logo.png", logo));
    const key = `org/${s.orgA}/skills/${id}/${sha(logo)}`;
    const url = new URL(answer.uploadUrl as string);
    // Security review: the presigned PUT names a one-off staging key, never the immutable content key a version reads.
    expect(decodeURIComponent(url.pathname)).toMatch(
      new RegExp(`^/${TEST_BUCKET}/org/${s.orgA}/skills/${id}/staging/[0-9a-f-]{36}/${sha(logo)}$`),
    );
    expect(answer.uploadUrl).not.toContain("logo");
    expect(answer.uploadUrl).not.toContain(s.anaId);
    await putObject(answer, logo);
    expect((await ok(view(s.ana, id))).files).toEqual([
      {
        path: "assets/logo.png",
        change: "added",
        kind: "binary",
        bytes: logo.byteLength,
        sha256: sha(logo),
        conflict: false,
      },
    ]);
    // The same bytes under another path: already stored, nothing to send.
    expect(await ok(upload(s.ana, id, "assets/copy.png", logo))).toEqual({
      uploadUrl: null,
      headers: {},
      expiresAt: null,
    });

    expect(await ok(save(s.ana, id, "minor", "Adds the logo"), 201)).toEqual({ seq: 2, version: "1.1.0" });
    // The saved version's bytes were written by the server under the content key; replaying the old presigned PUT
    // with other bytes after the save reaches only the dead staging key, never the version's object.
    const forged = new Uint8Array(logo.byteLength).fill(0x41);
    await putObject(answer, forged);
    const storage = s.stack.built.storage;
    if (!storage) throw new Error("the stack has no object storage");
    const stored = await storage.rangeGet(key, logo.byteLength);
    expect(sha(stored)).toBe(sha(logo));
    // Uploading bytes already stored under the content key needs nothing.
    expect(await ok(upload(s.ana, id, "assets/again.png", logo))).toEqual({
      uploadUrl: null,
      headers: {},
      expiresAt: null,
    });
    const files = await filesOf((await versionsOf(id))[1]!.id);
    for (const path of ["assets/copy.png", "assets/logo.png"]) {
      expect(files.find((f) => f.path === path)).toMatchObject({
        kind: "binary",
        object_key: key,
        text: null,
        bytes: logo.byteLength,
        sha256: sha(logo),
      });
    }
  });

  it("uploads and saves refuse what a skill can't hold", async () => {
    const skill = await anaSkill("bad-binaries");
    const id = skill.skillId;
    await fails(upload(s.ana, id, "assets/huge.bin", new Uint8Array(MIB + 1)), 400, "skill_invalid");
    await fails(upload(s.ana, id, "SKILL.md", new Uint8Array(4)), 400, "skill_invalid");

    // A program: refused when the version is saved.
    const elf = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, ...randomBytes(512)]);
    await putObject(await ok(upload(s.ana, id, "assets/tool.bin", elf)), elf);
    const program = await fails(save(s.ana, id, "patch", "Adds a tool"), 422, "skill_blocked");
    expect(program.error.details).toEqual({ findings: [{ code: "executable", path: "assets/tool.bin" }] });
    expect(await versionsOf(id)).toHaveLength(1);
    // Discard queues the sweep of the never-saved upload, an hour later, once per organization.
    expect((await ok(api(s.ana, "DELETE", `/${id}/working`))).files).toEqual([]);
    const sweeps = await q(
      "select data, singleton_key, start_after > now() + interval '50 minutes' as later from pgboss.job where name = 'skill_object.sweep'",
    );
    expect(sweeps).toContainEqual({
      data: { organizationId: s.orgA },
      singleton_key: `skills-sweep:${s.orgA}`,
      later: true,
    });

    // Bytes that are not the declared ones.
    const real = randomBytes(256);
    const claimed = randomBytes(256);
    await putObject(await ok(upload(s.ana, id, "assets/swap.png", real, sha(claimed))), real);
    const swapped = await fails(save(s.ana, id, "patch", "Adds a picture"), 422, "skill_invalid");
    expect(swapped.error.details).toEqual({ path: "assets/swap.png" });
    await ok(api(s.ana, "DELETE", `/${id}/working`));

    // Never uploaded.
    await ok(upload(s.ana, id, "assets/missing.png", randomBytes(64)));
    expect(
      (await fails(save(s.ana, id, "patch", "Adds nothing"), 422, "skill_invalid")).error.details,
    ).toEqual({
      path: "assets/missing.png",
    });
    await ok(api(s.ana, "DELETE", `/${id}/working`));

    // Past 5 MiB in total.
    for (let i = 0; i < 4; i++) await ok(upload(s.ana, id, `assets/part-${i}.bin`, randomBytes(MIB)));
    await fails(upload(s.ana, id, "assets/part-4.bin", randomBytes(MIB)), 400, "skill_invalid");
    expect((await ok(view(s.ana, id))).files).toHaveLength(4);
    await ok(api(s.ana, "DELETE", `/${id}/working`));
    expect(await versionsOf(id)).toHaveLength(1);
  });
});

describe("a version holding a secret and a program (D-28, D-34)", () => {
  it("names every blocking finding at once: the secret's file and line and the program's file", async () => {
    const skill = await anaSkill("secret-and-program");
    const id = skill.skillId;
    // A key can reach a working copy only through a draft (PUT refuses it); Nova's draft carries one in a script.
    const key = ["AK", "IA", "R7NB", "Q3XM", "V8LC", "2KTD"].join("");
    await s.su.query("delete from app.agent_usage_daily");
    await finishFixtureTurns(s.stack, s.su, chatId);
    const msg = await ok(
      s.ana.request("POST", `/api/v1/conversations/${chatId}/messages`, {
        body: `update the skill ${randomUUID().slice(0, 6)}`,
      }) as Promise<Res>,
    );
    const turn = (
      await q(
        "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2",
        [`cell:${s.orgA}`, msg.id],
      )
    )[0]!.payload as Json;
    const drafted = await cell("/skills/draft", {
      eventId: turn.eventId,
      skillId: id,
      name: "secret-and-program",
      description: DESCRIPTION,
      body: "# secret-and-program\n\nSend it with the script.\n",
      files: [{ path: "scripts/send.sh", text: `#!/bin/sh\n# send\nexport AWS_ACCESS_KEY_ID=${key}\n` }],
      changelog: "Adds the send script",
    });
    expect(drafted.body, JSON.stringify(drafted.body)).toMatchObject({ ok: true, state: "blocked" });
    await ok(api(s.ana, "POST", `/${id}/working/load-draft`, { draftId: drafted.body?.draftId }));
    const elf = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, ...randomBytes(512)]);
    await putObject(await ok(upload(s.ana, id, "scripts/tool", elf)), elf);

    const refused = await fails(save(s.ana, id, "patch", "Adds the tools"), 422, "skill_blocked");
    const findings = (refused.error.details as { findings: Json[] }).findings;
    expect(findings).toEqual(
      expect.arrayContaining([
        { code: "secret", path: "scripts/send.sh", line: 3 },
        { code: "executable", path: "scripts/tool" },
      ]),
    );
    expect(JSON.stringify(refused)).not.toContain(key);
    expect(await versionsOf(id)).toHaveLength(1);
  });
});

describe("rename, delete and new files (D-02, D-13)", () => {
  it("rename, delete and new files", async () => {
    const skill = await anaSkill("reshape");
    const id = skill.skillId;
    await ok(
      api(s.ana, "POST", `/${id}/working/rename`, { from: "references/tone.md", to: "references/voice.md" }),
    );
    await ok(del(s.ana, id, "notes.md"));
    await ok(put(s.ana, id, "references/pricing.md", "Prices.\n", null));
    expect(
      (await ok(view(s.ana, id))).files.map((f: Json) => [f.path, f.change, f.fromPath ?? null, f.sha256]),
    ).toEqual([
      ["notes.md", "deleted", null, null],
      ["references/pricing.md", "added", null, sha("Prices.\n")],
      ["references/voice.md", "renamed", "references/tone.md", sha(TONE)],
    ]);
    const tree = await ok(api(s.ana, "GET", `/${id}/versions/working/files`));
    expect(tree.files.map((f: Json) => [f.path, f.change])).toEqual([
      ["SKILL.md", "none"],
      ["references/pricing.md", "new"],
      ["references/tone.md", "deleted"],
      ["references/voice.md", "new"],
      ["notes.md", "deleted"],
    ]);

    // Every skill keeps its SKILL.md; paths stay inside the skill and four folders deep.
    await fails(
      api(s.ana, "POST", `/${id}/working/rename`, { from: "SKILL.md", to: "README.md" }),
      400,
      "skill_invalid",
    );
    await fails(del(s.ana, id, "SKILL.md"), 400, "skill_invalid");
    await fails(
      api(s.ana, "POST", `/${id}/working/rename`, { from: "references/voice.md", to: "a/b/c/d/e/voice.md" }),
      400,
      "skill_invalid",
    );
    await fails(
      api(s.ana, "POST", `/${id}/working/rename`, { from: "references/voice.md", to: "../voice.md" }),
      400,
      "skill_invalid",
    );
    await fails(
      api(s.ana, "POST", `/${id}/working/rename`, {
        from: "references/voice.md",
        to: "references/pricing.md",
      }),
      400,
      "skill_invalid",
    );
    await fails(put(s.ana, id, "a/b/c/d/e/deep.md", "Deep.\n", null), 400, "skill_invalid");
    await fails(upload(s.ana, id, "a/b/c/d/e/deep.png", randomBytes(16)), 400, "skill_invalid");
    await fails(del(s.ana, id, "references/nothing.md"), 404, "skill_not_found");

    expect(await ok(save(s.ana, id, "major", "New layout"), 201)).toEqual({ seq: 2, version: "2.0.0" });
    const files = await filesOf((await versionsOf(id))[1]!.id);
    expect(files.map((f) => [f.path, f.text])).toEqual([
      ["SKILL.md", md("reshape", "# reshape\n\nBe brief.\n")],
      ["references/pricing.md", "Prices.\n"],
      ["references/voice.md", TONE],
    ]);

    // DELETE /working discards every change.
    await ok(put(s.ana, id, "references/voice.md", "Changed.\n", sha(TONE)));
    await ok(del(s.ana, id, "references/pricing.md"));
    expect((await ok(api(s.ana, "DELETE", `/${id}/working`))).files).toEqual([]);
    expect(await copyRowsOf(id, s.anaId)).toEqual([]);
    expect(await q("select 1 from app.skill_working_copies where skill_id = $1", [id])).toEqual([]);
  });

  it("the 101st file is refused", async () => {
    const extra = Array.from({ length: 97 }, (_, i) => ({ path: `refs/f${i}.md`, text: `File ${i}.\n` }));
    const skill = await anaSkill("hundred", extra);
    expect(skill).toBeDefined();
    await fails(put(s.ana, skill.skillId, "refs/one-more.md", "One more.\n", null), 400, "skill_invalid");
    await fails(upload(s.ana, skill.skillId, "assets/one-more.png", randomBytes(16)), 400, "skill_invalid");
    // Replacing a file keeps the count.
    await ok(put(s.ana, skill.skillId, "refs/f0.md", "Replaced.\n", sha("File 0.\n")));
  });
});

describe("Load draft (D-12, D-33)", () => {
  it("load-draft puts a card's update draft into the working copy", async () => {
    const skill = await anaSkill("nova-update");
    const id = skill.skillId;
    const staged = await stageUpdateDraft(id, "nova-update", "# nova-update\n\nNova's version.\n", true);
    await fails(
      api(s.mia, "POST", `/${id}/working/load-draft`, { draftId: staged.draftId }),
      404,
      "skill_not_found",
    );
    expect(await copyRowsOf(id, s.miaId)).toEqual([]);

    const loaded = await ok(api(s.ana, "POST", `/${id}/working/load-draft`, { draftId: staged.draftId }));
    expect(loaded).toMatchObject({
      skillId: id,
      draftId: staged.draftId,
      base: { seq: 1, version: "1.0.0" },
    });
    expect(loaded.files.map((f: Json) => [f.path, f.change])).toEqual([["SKILL.md", "modified"]]);
    const draftMd = (await copyRowsOf(id, s.anaId))[0]!.text as string;
    expect(draftMd).toContain("Nova's version.");

    expect(await ok(save(s.ana, id, "minor", "Nova's rewrite"), 201)).toEqual({ seq: 2, version: "1.1.0" });
    const v2 = (await versionsOf(id))[1]!;
    expect(v2).toMatchObject({ origin: "editor", outside_content: true, author_user_id: s.anaId });
    const draft = (await q("select * from app.skill_drafts where id = $1", [staged.draftId]))[0]!;
    expect(draft).toMatchObject({ state: "saved", saved_version_id: v2.id });
    expect(
      (
        await q("select status, decided_by from app.approval_requests where id = $1", [
          draft.approval_request_id,
        ])
      )[0],
    ).toEqual({ status: "applied", decided_by: s.anaId });
    expect(
      (
        await q(
          "select metadata from app.audit_events where action = 'approval.decided' and resource_id = $1",
          [draft.approval_request_id],
        )
      )[0]!.metadata,
    ).toMatchObject({ selfApproved: true, edited: true });
    // Saved from the working copy (UI-SPEC § 7 Edit): the card reads "Saved by you with changes".
    expect(
      (await ok(s.ana.request("GET", `/api/v1/skill-drafts/${staged.draftId}`) as Promise<Res>)).decided,
    ).toMatchObject({ edited: true });
    // A saved draft cannot be loaded again.
    await fails(
      api(s.ana, "POST", `/${id}/working/load-draft`, { draftId: staged.draftId }),
      404,
      "skill_not_found",
    );
  });
});

describe("isolation (T-0727-26-T)", () => {
  it("an admin and Leo read no working copy", async () => {
    const skill = await anaSkill("private-copy");
    const id = skill.skillId;
    await ok(put(s.ana, id, "references/tone.md", "Private change.\n", sha(TONE)));
    await fails(view(s.sam, id), 404, "skill_not_found");
    await fails(put(s.sam, id, "references/tone.md", "Sam's.\n", sha(TONE)), 404, "skill_not_found");
    await fails(view(s.leo, id), 404, "skill_not_found");
    await fails(save(s.leo, id, "patch", "Leo's"), 404, "skill_not_found");

    const rowsSeen = (organizationId: string, userId: string) =>
      core().db.withTenant({ organizationId, userId }, async (tx) => ({
        copies: (await tx.execute(sql`select id from app.skill_working_copies`)).rows.length,
        files: (await tx.execute(sql`select path from app.skill_working_files`)).rows.length,
        anas: (
          await tx.execute(
            sql`select path from app.skill_working_files where owner_user_id = ${s.anaId}::uuid`,
          )
        ).rows.length,
      }));
    expect(await rowsSeen(s.orgA, s.samId)).toEqual({ copies: 0, files: 0, anas: 0 });
    expect(await rowsSeen(s.orgB, s.leoId)).toEqual({ copies: 0, files: 0, anas: 0 });
    expect((await rowsSeen(s.orgA, s.miaId)).anas).toBe(0);
    expect((await rowsSeen(s.orgA, s.anaId)).anas).toBeGreaterThan(0);
  });
});
