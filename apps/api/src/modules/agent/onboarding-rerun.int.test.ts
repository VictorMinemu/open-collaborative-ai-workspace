import { randomUUID } from "node:crypto";
import { type ProfileSectionsValue, renderProfileMarkdown } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertConnectorAccount } from "../../testing-connectors";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * Review of 2026-12-28 (every access has to stay): the person can always run the interview again
 * with `/perfil` (or `/profile`) without resetting anything. A restart starts a new running interview in the chat where
 * it is typed; the person's connections, Saved files and memory files stay exactly as they were; the confirmed
 * `PROFILE.md` stays, is what the new interview starts from, and is replaced only when the person saves a new profile.
 *
 * Real PostgreSQL, Redis and pg-boss. Cast (on `startSandboxStack`): Ana = `s.sam` (standard member, owns Nova).
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;
let scopeId: string;
let serverId: string;

const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];

const FIRST: ProfileSectionsValue = {
  whoYouAre: "Ana, account manager in Sales.",
  toolsYouUse: "Zendesk and the CRM.",
};
const SECOND: ProfileSectionsValue = {
  whoYouAre: "Ana, head of Sales since December.",
  toolsYouUse: "Zendesk, the CRM and Outlook.",
};
const NOTE = "# Clientes\n\nIberia renewals in March.\n";

/** One delivered Nova turn in Ana's DM (the daily turn budget cleared first). */
async function anaTurn(body?: string): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  return s.turnOf(s.sam, novaDm, novaId, body === undefined ? {} : { body });
}

const rowOf = async () => (await q("select * from app.agent_onboarding where agent_id = $1", [novaId]))[0]!;

const profileFile = async () =>
  (
    await q(
      "select id, version, content from app.memory_files where scope_id = $1 and lower(path) = 'profile.md' and deleted_at is null",
      [scopeId],
    )
  )[0] ?? null;

/** Nova proposes `sections` on `turn` (the cell's `ocw_profile_propose`) and Ana saves it as proposed. */
async function proposeAndSave(turn: Json, sections: ProfileSectionsValue): Promise<void> {
  const proposed = await s.cell("/profile/propose", { eventId: turn.eventId, agentName: "Nova", sections });
  expect(proposed.status, JSON.stringify(proposed.body)).toBe(200);
  expect(proposed.body?.ok, JSON.stringify(proposed.body)).toBe(true);
  const saved = await s.sam.request(
    "POST",
    `/api/v1/memory/profile-proposals/${proposed.body!.approvalId}/save`,
    {
      baseVersion: (await profileFile())?.version ?? null,
    },
  );
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}

/** Everything of Ana's that a restart must leave alone, as stored. */
async function keepables(): Promise<Json> {
  return {
    connections: await q(
      "select id, server_id, status, label, secret_id, updated_at from app.connector_accounts where owner_user_id = $1 order by id",
      [s.samId],
    ),
    saved: await q(
      "select id, name, version, sha256, updated_at from app.saved_files where owner_user_id = $1 order by id",
      [s.samId],
    ),
    memory: await q(
      "select id, path, version, content, deleted_at from app.memory_files where scope_id = $1 order by path",
      [scopeId],
    ),
  };
}

beforeAll(async () => {
  s = await startSandboxStack();
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);

  // Ana's first interview, saved through the profile card: the row is done and PROFILE.md exists.
  await proposeAndSave(await anaTurn("Hola, empecemos"), FIRST);
  expect((await rowOf()).status).toBe("done");
  scopeId = (
    await ok(
      s.sam.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId: novaId }) as Promise<Res>,
    )
  ).id as string;
  expect((await profileFile())?.content).toBe(renderProfileMarkdown(FIRST));

  // Her memory beyond the profile, one connection of her own and one Saved file.
  await ok(
    s.sam.request("POST", `/api/v1/memory/scopes/${scopeId}/files`, {
      path: "notes/clientes.md",
      content: NOTE,
    }) as Promise<Res>,
  );
  serverId = randomUUID();
  await s.su.query(
    `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, auth_mode, member_header_name,
                                  created_by, install_origin, org_enabled, status)
     values ($1, $2, 'Zendesk', 'zendesk', 'streamable-http', 'https://zendesk.example.test/mcp', 'per_member_secret',
             'Authorization', null, 'admin', true, 'ready')`,
    [serverId, s.orgA],
  );
  await insertConnectorAccount(s.su, {
    organization_id: s.orgA,
    server_id: serverId,
    custody: "member",
    owner_user_id: s.samId,
    method: "secret",
  });
  await s.su.query(
    `insert into app.saved_files (organization_id, owner_user_id, name, object_key, size_bytes, content_type, sha256)
     values ($1, $2, 'propuesta.pdf', $3, 1024, 'application/pdf', $4)`,
    [s.orgA, s.samId, `saved/${randomUUID()}`, "a".repeat(64)],
  );
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("/perfil runs the interview again and keeps everything else (meeting 2026-12-28)", () => {
  let before: Json;
  let firstProfile: Json;

  it("Ana's '/perfil' in the DM starts a new running interview there, from her saved profile and with her connections", async () => {
    before = await keepables();
    expect(before.connections).toHaveLength(1);
    expect(before.saved).toHaveLength(1);
    expect((before.memory as Json[]).map((m) => m.path).sort()).toEqual([
      "MEMORY.md",
      "PROFILE.md",
      "notes/clientes.md",
    ]);
    firstProfile = (await profileFile())!;
    const done = await rowOf();

    const turn = await anaTurn("/perfil");
    expect(turn.turn.onboarding?.skill?.name).toBe("onboarding");
    // The new interview reads before it asks: the saved profile and the connection she already has.
    expect(turn.turn.onboarding.personContext.currentProfile).toBe(renderProfileMarkdown(FIRST));
    expect(turn.turn.onboarding.personContext.connectorsConnected).toEqual(["Zendesk"]);
    expect(turn.turn.onboarding.skill.text).not.toMatch(/^Tandem note: the person pressed Save/u);

    expect(await rowOf()).toMatchObject({
      status: "running",
      runs: (done.runs as number) + 1,
      conversation_id: novaDm,
      turns: 1,
      completed_at: null,
    });
    const state = await ok(s.sam.request("GET", `/api/v1/agents/${novaId}/onboarding`) as Promise<Res>);
    expect(state).toEqual({ status: "running", conversationId: novaDm, offered: false });

    // Nothing else moved: same rows, same versions, same timestamps.
    expect(await keepables()).toEqual(before);
    const saved = await ok(s.sam.request("GET", "/api/v1/me/saved-files") as Promise<Res>);
    expect((saved.items as Json[]).map((f) => f.name)).toEqual(["propuesta.pdf"]);
  });

  it("while the new interview runs, the old PROFILE.md stays and every turn still reads it", async () => {
    const turn = await anaTurn("Ahora llevo todo Ventas");
    expect(turn.turn.onboarding.personContext.currentProfile).toBe(renderProfileMarkdown(FIRST));
    expect(await profileFile()).toEqual(firstProfile);
    expect((await rowOf()).status).toBe("running");

    // A proposal alone changes nothing: only Save writes the profile.
    const proposed = await s.cell("/profile/propose", {
      eventId: turn.eventId,
      agentName: "Nova",
      sections: SECOND,
    });
    expect(proposed.body?.ok, JSON.stringify(proposed.body)).toBe(true);
    expect(await profileFile()).toEqual(firstProfile);
    expect(await keepables()).toEqual(before);
  });

  it("saving the new profile replaces PROFILE.md and ends the run; connections, Saved files and other memory stay", async () => {
    await proposeAndSave(await anaTurn("Guárdalo"), SECOND);
    const file = (await profileFile())!;
    expect(file.content).toBe(renderProfileMarkdown(SECOND));
    expect(file.id).toBe(firstProfile.id);
    expect(file.version).toBeGreaterThan(firstProfile.version as number);
    expect((await rowOf()).status).toBe("done");

    const after = await keepables();
    expect(after.connections).toEqual(before.connections);
    expect(after.saved).toEqual(before.saved);
    // Every other memory file (the root MEMORY.md, her notes) is untouched.
    const others = (rows: Json[]) => rows.filter((m) => m.path !== "PROFILE.md");
    expect(others(after.memory as Json[])).toEqual(others(before.memory as Json[]));
    expect(others(after.memory as Json[]).map((m) => m.path)).toEqual(["MEMORY.md", "notes/clientes.md"]);
  });
});
