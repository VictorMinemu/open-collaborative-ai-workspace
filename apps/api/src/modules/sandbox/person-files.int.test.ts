import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { createSandboxModule, type SandboxPersonFiles } from ".";

/**
 * 07.25-05 (AGS3-01, AGS3-04, AGS3-06; D-02, D-03, D-31, D-37): the person-scoped sandbox reader other modules call
 * without a request (plan 14's file reference resolver). It decides exactly like the people's Sandbox tab
 * (`sandbox.files` on the bot, through the resolver) as an explicit actor inside `withTenant`, and reads through the
 * network-none files helper, so a sleeping sandbox is readable and is never started. Refused, unknown, missing, a
 * folder and an invalid path all answer `null`; no sandboxd call happens before the decision allows.
 *
 * Cast: Sam (the stack's `sam`) owns the personal bot Nova; Ana (the stack's `alex` client) is a member of the same
 * organization who manages nothing; Eve is organization B's admin; Scout is a team bot Sam does not configure.
 */

let s: SandboxStack;
let reader: SandboxPersonFiles;
let nova: string;

const PLAN = "# Plan\n\n- ship the files page\n- read it asleep\n";
const NOTES_NON_ASCII = "Señal: café, naïve, 東京 ✓\n";
const MIB = 1024 * 1024;

/** A file written straight into the fake sandboxd (the bot's workspace), as the bot would have. */
async function seed(agentId: string, path: string, content: string, orgId = s.orgA) {
  const res = await fetch(`${s.sandboxd.url}/v1/files/write`, {
    method: "POST",
    headers: { authorization: `Bearer ${s.sandboxd.token}`, "content-type": "application/json" },
    body: JSON.stringify({ target: { orgId, agentId }, path, content, encoding: "utf8", mode: "overwrite" }),
  });
  expect(res.status).toBe(200);
}

/** One op straight on the fake sandboxd, with its token (lifecycle set-up only). */
async function fakeOp(path: string, body: Json) {
  const res = await fetch(`${s.sandboxd.url}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${s.sandboxd.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
}

const calls = (op: string): number => s.sandboxd.stats().calls[op] ?? 0;
/** Every files op the reader could make, summed: "no sandboxd call" means this did not move. */
const fileCalls = (): number => calls("filesStat") + calls("filesDownload") + calls("filesRead");

const sam = () => ({ organizationId: s.orgA, userId: s.samId });
const ana = () => ({ organizationId: s.orgA, userId: s.alexId });

beforeAll(async () => {
  s = await startSandboxStack();
  const personFiles = s.stack.built.sandbox.personFiles;
  if (!personFiles) throw new Error("personFiles is not configured with sandboxd");
  reader = personFiles;
  nova = (await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>)).agent.id as string;
  await seed(nova, "notes/plan.md", PLAN);
  await seed(nova, "notes/señal.txt", NOTES_NON_ASCII);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("a sandbox configurer reads a bot's file as a person", () => {
  it("a sandbox configurer stats and reads a file: bytes, size and version = sha256 of the bytes", async () => {
    const st = await reader.stat(sam(), { agentId: nova, path: "notes/plan.md" });
    expect(st).toEqual({
      path: "notes/plan.md",
      name: "plan.md",
      size: Buffer.byteLength(PLAN),
      modifiedAt: expect.any(String),
    });

    const r = await reader.read(sam(), { agentId: nova, path: "notes/plan.md" }, { maxBytes: MIB });
    if (r?.kind !== "file") throw new Error(`expected a file, got ${JSON.stringify(r)}`);
    expect(r.name).toBe("plan.md");
    expect(r.size).toBe(Buffer.byteLength(PLAN));
    expect(r.modifiedAt).toEqual(expect.any(String));
    expect(Buffer.isBuffer(r.bytes)).toBe(true);
    expect(r.bytes.equals(Buffer.from(PLAN, "utf8"))).toBe(true);
    expect(r.version).toBe(createHash("sha256").update(r.bytes).digest("hex"));
    expect(r.version).toMatch(/^[0-9a-f]{64}$/u);

    // Non-ASCII content and name: byte for byte, size in bytes.
    const n = await reader.read(sam(), { agentId: nova, path: "notes/señal.txt" }, { maxBytes: MIB });
    if (n?.kind !== "file") throw new Error(`expected a file, got ${JSON.stringify(n)}`);
    expect(n.name).toBe("señal.txt");
    expect(n.bytes.equals(Buffer.from(NOTES_NON_ASCII, "utf8"))).toBe(true);
    expect(n.size).toBe(Buffer.byteLength(NOTES_NON_ASCII));
    expect(n.version).toBe(createHash("sha256").update(Buffer.from(NOTES_NON_ASCII, "utf8")).digest("hex"));
    expect(n.version).not.toBe(r.version);
  });

  it("a member who may not manage that sandbox gets null exactly like an unknown bot", async () => {
    const before = fileCalls();
    // Ana may not manage Nova's sandbox: null, and sandboxd is never asked.
    expect(await reader.stat(ana(), { agentId: nova, path: "notes/plan.md" })).toBeNull();
    expect(await reader.read(ana(), { agentId: nova, path: "notes/plan.md" }, { maxBytes: MIB })).toBeNull();
    expect(fileCalls()).toBe(before);

    // An unknown bot id and a team bot Sam does not configure look the same.
    const unknown = randomUUID();
    expect(await reader.stat(sam(), { agentId: unknown, path: "notes/plan.md" })).toBeNull();
    expect(
      await reader.read(sam(), { agentId: unknown, path: "notes/plan.md" }, { maxBytes: MIB }),
    ).toBeNull();
    await seed(s.scoutId, "notes/plan.md", PLAN);
    const beforeScout = fileCalls();
    expect(await reader.stat(sam(), { agentId: s.scoutId, path: "notes/plan.md" })).toBeNull();
    expect(
      await reader.read(sam(), { agentId: s.scoutId, path: "notes/plan.md" }, { maxBytes: MIB }),
    ).toBeNull();
    expect(fileCalls()).toBe(beforeScout);

    // A missing file and a folder on Sam's own bot look the same too.
    expect(await reader.stat(sam(), { agentId: nova, path: "notes/missing.md" })).toBeNull();
    expect(
      await reader.read(sam(), { agentId: nova, path: "notes/missing.md" }, { maxBytes: MIB }),
    ).toBeNull();
    expect(await reader.stat(sam(), { agentId: nova, path: "notes" })).toBeNull();
    expect(await reader.read(sam(), { agentId: nova, path: "notes" }, { maxBytes: MIB })).toBeNull();
  });

  it("cross-tenant null: organization B's admin, and an actor who is not a member of organization A", async () => {
    const before = fileCalls();
    const eveInB = { organizationId: s.orgB, userId: s.eveId };
    expect(await reader.stat(eveInB, { agentId: nova, path: "notes/plan.md" })).toBeNull();
    expect(await reader.read(eveInB, { agentId: nova, path: "notes/plan.md" }, { maxBytes: MIB })).toBeNull();
    const eveInA = { organizationId: s.orgA, userId: s.eveId };
    expect(await reader.stat(eveInA, { agentId: nova, path: "notes/plan.md" })).toBeNull();
    expect(await reader.read(eveInA, { agentId: nova, path: "notes/plan.md" }, { maxBytes: MIB })).toBeNull();
    expect(fileCalls()).toBe(before);
  });

  it("a stopped sbx is still read (files helper), and the read never starts it", async () => {
    const target = { orgId: s.orgA, agentId: nova };
    // sandboxd holds no policy until one is pushed; version 0 never overrides a newer one the API pushed.
    await fakeOp("/v1/policy", { orgId: s.orgA, version: 0, killed: false });
    await fakeOp("/v1/sandboxes/ensure", { target });
    await fakeOp("/v1/sandboxes/stop", { target, reason: "idle" });
    expect(s.sandboxd.fake.stateOf(target)).toBe("stopped");

    const ensures = calls("ensure");
    const r = await reader.read(sam(), { agentId: nova, path: "notes/plan.md" }, { maxBytes: MIB });
    expect(r?.kind).toBe("file");
    expect(await reader.stat(sam(), { agentId: nova, path: "notes/plan.md" })).not.toBeNull();
    expect(calls("ensure")).toBe(ensures);
    expect(s.sandboxd.fake.stateOf(target)).toBe("stopped");
  });

  it("over maxBytes → too_large with the size, never downloaded", async () => {
    await seed(nova, "data/big.csv", "x".repeat(3000));
    const downloads = calls("filesDownload");
    expect(await reader.read(sam(), { agentId: nova, path: "data/big.csv" }, { maxBytes: 1024 })).toEqual({
      kind: "too_large",
      size: 3000,
    });
    expect(calls("filesDownload")).toBe(downloads);
    // At the limit it is read.
    const exact = await reader.read(sam(), { agentId: nova, path: "data/big.csv" }, { maxBytes: 3000 });
    expect(exact?.kind).toBe("file");
  });

  it("an invalid path (../x, /etc/passwd, empty, a//b) → null without a sandboxd call", async () => {
    const before = fileCalls();
    for (const path of ["../x", "/etc/passwd", "", "a//b", "notes/../plan.md", "a\\b"]) {
      expect(await reader.stat(sam(), { agentId: nova, path })).toBeNull();
      expect(await reader.read(sam(), { agentId: nova, path }, { maxBytes: MIB })).toBeNull();
    }
    expect(fileCalls()).toBe(before);
  });

  it("reads are not audited and no log line carries the path or the content", async () => {
    const auditsOf = async () =>
      Number(
        (
          await s.su.query(
            "select count(*)::int as n from app.audit_events where organization_id = $1 and agent_id = $2",
            [s.orgA, nova],
          )
        ).rows[0]?.n ?? 0,
      );
    const before = await auditsOf();
    const logsBefore = s.logs.length;
    await reader.read(sam(), { agentId: nova, path: "notes/plan.md" }, { maxBytes: MIB });
    await reader.stat(sam(), { agentId: nova, path: "notes/plan.md" });
    await reader.read(ana(), { agentId: nova, path: "notes/plan.md" }, { maxBytes: MIB });
    expect(await auditsOf()).toBe(before);
    const lines = s.logs.slice(logsBefore).join("\n");
    expect(lines).not.toContain("plan.md");
    expect(lines).not.toContain("ship the files page");
  });

  it("sandboxd not configured → personFiles is null", () => {
    expect(createSandboxModule(s.stack.built.core, { client: null }).personFiles).toBeNull();
  });
});
