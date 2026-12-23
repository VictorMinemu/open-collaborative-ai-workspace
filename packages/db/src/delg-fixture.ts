import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll } from "vitest";
import { createTenantDb, type TenantDb, type Tx } from "./tenant";
import { startTestDatabase, type TestDatabase } from "./testing";

// Enumerated explicitly so a future protected relation must supply a populated control of its own.
export const DELG_TABLES = [
  "delegated_mandates",
  "delegated_turns",
  "delegated_targets",
  "delegated_actions",
  "adaptive_nominations",
  "adaptive_families",
  "adaptive_rules",
  "adaptive_reviewers",
  "adaptive_predictions",
  "adaptive_decisions",
  "adaptive_effects",
  "adaptive_feedback",
  "adaptive_holds",
  "adaptive_reviews",
  "adaptive_activations",
  "adaptive_releases",
  "adaptive_claims",
  "transfer_receipts",
  "transfer_origins",
  "saved_folders",
  "saved_file_provenance",
  "file_share_epochs",
  "file_share_reviews",
  "file_share_grants",
  "file_share_members",
  "file_share_items",
  "file_share_edges",
  "file_share_edits",
  "file_share_documents",
  "file_share_chunks",
  "public_file_policies",
  "public_file_links",
  "public_file_items",
  "public_file_streams",
  "personal_exports",
  "personal_export_items",
  "personal_export_attempts",
  "personal_export_parts",
  "personal_export_receipts",
  "personal_export_tombstones",
] as const;
export type DelgTable = (typeof DELG_TABLES)[number];
export const isDelgTable = (qualified: string) => DELG_TABLES.some((name) => qualified === `app.${name}`);
export const PRIVATE_WRITES: readonly DelgTable[] = [
  "adaptive_predictions",
  "adaptive_decisions",
  "adaptive_effects",
  "adaptive_holds",
  "adaptive_activations",
  "adaptive_releases",
  "adaptive_claims",
  "saved_folders",
  "file_share_epochs",
  "file_share_grants",
  "file_share_members",
  "file_share_items",
  "file_share_edges",
  "file_share_documents",
  "file_share_chunks",
  "public_file_policies",
  "public_file_links",
  "public_file_items",
  "public_file_streams",
  "personal_export_attempts",
  "personal_export_parts",
  "personal_export_receipts",
  "personal_export_tombstones",
];

/** Historical rows for the isolation inventory. No active delegation, learning activation, public link or ready export. */
export async function seedDelgTenant(c: pg.Client) {
  const org = randomUUID(),
    owner = randomUUID(),
    reader = randomUUID(),
    admin = randomUUID(),
    peer = randomUUID(),
    reviewer = randomUUID();
  const otherReviewer = randomUUID(),
    session = randomUUID(),
    actor = randomUUID(),
    team = randomUUID(),
    unit = randomUUID();
  const conv = randomUUID(),
    msg = randomUUID(),
    event = randomUUID(),
    server = randomUUID(),
    saved = randomUUID();
  // One clock reading: a claim may last exactly 60 s, so `past` and `now` read a millisecond apart break its check.
  const now = new Date(),
    past = new Date(now.getTime() - 60_000),
    short = new Date(now.getTime() + 180_000),
    later = new Date(now.getTime() + 3599_000);
  const digest = "a".repeat(64);
  const insert = async (table: string, fields: Record<string, unknown>) => {
    const row = { id: randomUUID(), organization_id: org, ...fields };
    const cols = Object.keys(row).map((k) => `"${k}"`);
    await c.query(
      `insert into app.${table} (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")})`,
      Object.values(row),
    );
    return row.id;
  };
  await c.query("insert into auth.organization(id,name,slug) values ($1,'Fixture',$2)", [org, org]);
  for (const [id, label] of [
    [owner, "Sam"],
    [reader, "Riley"],
    [admin, "Alex"],
    [peer, "Olive"],
    [reviewer, "Remi"],
    [otherReviewer, "Kit"],
  ] as const) {
    await c.query("insert into auth.user(id,name,email) values ($1,$2,$3)", [
      id,
      label,
      `${id}@fixture.test`,
    ]);
    await insert("org_members", {
      user_id: id,
      display_name: label,
      role: id === admin ? "admin" : "standard",
    });
  }
  await c.query(
    "insert into auth.session(id,user_id,token,active_organization_id,expires_at) values ($1,$2,$3,$4,now()+interval '1 hour')",
    [session, owner, randomUUID(), org],
  );
  await insert("org_units", { id: unit, name: "Studio", kind: "team", path: [unit] });
  for (const id of [owner, reader])
    await c.query("insert into app.unit_memberships(organization_id,unit_id,user_id) values ($1,$2,$3)", [
      org,
      unit,
      id,
    ]);
  for (const [id, name] of [
    [actor, "Cedar"],
    [team, "Elm"],
  ] as const)
    await insert("agents", {
      id,
      name,
      username: name.toLowerCase(),
      status: "ready",
      scope: id === actor ? "personal" : "team",
      owner_user_id: id === actor ? owner : null,
      unit_id: id === actor ? null : unit,
      instructions: "Fixture",
      model_provider: "mock",
      model_id: "mock-1",
    });
  await insert("conversations", {
    id: conv,
    kind: "channel",
    name: "General",
    slug: "general",
    created_by: owner,
  });
  for (const id of [owner, reader])
    await c.query(
      "insert into app.conversation_members(organization_id,conversation_id,member_kind,member_id,role) values ($1,$2,'user',$3,$4)",
      [org, conv, id, id === owner ? "owner" : "member"],
    );
  await insert("messages", {
    id: msg,
    conversation_id: conv,
    author_kind: "user",
    author_id: owner,
    body: "Fixture",
    seq: 1,
  });
  await c.query(
    "insert into app.agent_turns(organization_id,event_id,agent_id,user_id,conversation_id,conversation_kind,message_id) values ($1,$2,$3,$4,$5,'channel',$6)",
    [org, event, actor, owner, conv, msg],
  );
  await insert("mcp_servers", {
    id: server,
    name: "Inventory",
    safe_name: "m1234abcd",
    transport: "streamable-http",
    url: "https://inventory.example.test/mcp",
  });
  const execution = await insert("agent_tool_calls", {
    agent_id: actor,
    user_id: owner,
    event_id: event,
    tool: "read_record",
    source_kind: "mcp",
    decision: "denied",
    status: "blocked",
  });
  const approval = await insert("approval_requests", {
    kind: "agent.delegate_change",
    mode: "server_apply",
    resource_type: "agent",
    resource_id: team,
    action_hash: digest,
    requested_by_agent_id: actor,
    requested_for_user_id: owner,
    status: "denied",
    expires_at: later,
  });
  const pair = { requester_id: owner, agent_id: actor };
  const mandate = await insert("delegated_mandates", {
    ...pair,
    operation: "create",
    unit_id: unit,
    fields: ["name"],
    session_id: session,
    policy_revision: 1,
    expires_at: later,
  });
  const turn = { ...pair, event_id: event, session_id: session, conversation_id: conv };
  await insert("delegated_turns", { ...turn, message_id: msg });
  const target = await insert("delegated_targets", {
    mandate_id: mandate,
    username: "fir",
    expires_at: short,
    released_at: now,
  });
  await insert("delegated_actions", {
    ...turn,
    mandate_id: mandate,
    mandate_revision: 1,
    policy_revision: 1,
    approval_id: approval,
    reserved_id: target,
    target_revision: "1",
    input_digest: digest,
    before_digest: digest,
    authority_digest: digest,
    review: {},
    expires_at: short,
    created_at: past,
    settled_at: now,
    result: "declined",
    decided_by: owner,
  });
  await insert("adaptive_nominations", {
    ...pair,
    installation_id: server,
    record_id: 7,
    created_at: past,
    ended_at: now,
  });
  const family = await insert("adaptive_families", pair);
  const rule = await insert("adaptive_rules", {
    ...pair,
    family_id: family,
    version: 1,
    record_id: 7,
    installation_id: server,
    endpoint_digest: digest,
    schema_digest: digest,
    account_digest: digest,
    authority_digest: digest,
    reviewer_digest: digest,
    audience_digest: digest,
    destination_digest: digest,
    operation_digest: digest,
    partition_digest: digest,
    disclosure_digest: digest,
    policy_revision: 1,
    enrolled_by: admin,
    created_at: past,
    ended_at: now,
  });
  await insert("adaptive_reviewers", { rule_id: rule, reviewer_id: reviewer, position: 1 });
  const prediction = await insert("adaptive_predictions", {
    rule_id: rule,
    partition_digest: digest,
    event_id: event,
    approval_id: approval,
    action_digest: digest,
    occurrence_digest: digest,
    mode: "manual",
    eligible: false,
    reason: "excluded",
  });
  await insert("adaptive_decisions", {
    prediction_id: prediction,
    rule_id: rule,
    reviewer_id: reviewer,
    decision_ms: 0,
    action_digest: digest,
    outcome: "denied",
  });
  await insert("adaptive_effects", {
    prediction_id: prediction,
    event_id: event,
    action_digest: digest,
    result: "denied",
    execution_id: execution,
  });
  const hold = await insert("adaptive_holds", {
    family_id: family,
    prediction_id: prediction,
    source_digest: digest,
    reason: "denied",
    epoch: 1,
  });
  const review = await insert("adaptive_reviews", {
    rule_id: rule,
    admin_id: admin,
    session_id: randomUUID(),
    epoch: 1,
    revision: 1,
    evidence_digest: digest,
    commitment: digest,
    incidents: [],
    expires_at: short,
    valid_until: later,
  });
  const activation = await insert("adaptive_activations", {
    rule_id: rule,
    family_id: family,
    review_id: review,
    epoch: 1,
    approved_by: admin,
    reason: "verified_history",
    expires_at: later,
    created_at: past,
    ended_at: now,
  });
  await insert("adaptive_releases", { hold_id: hold, activation_id: activation, acknowledged_by: admin });
  await insert("adaptive_claims", {
    family_id: family,
    activation_id: activation,
    prediction_id: prediction,
    event_id: event,
    execution_id: execution,
    epoch: 1,
    created_at: past,
    expires_at: now,
    settled_at: now,
    result: "timeout",
  });
  // A denial is manual. Only a successful automatic effect can be reported.
  // Exercise the real trigger as the requester, with settings local to this statement.
  await c.query(
    `with actor as materialized (
        select set_config('app.organization_id',$1,true) as org, set_config('app.user_id',$2,true) as person
      )
      insert into app.adaptive_feedback(organization_id,prediction_id,owner_id,kind)
      select org::uuid,$3,person::uuid,'feedback' from actor`,
    [org, owner, prediction],
  );
  const delivery = randomUUID();
  const receipt = await insert("transfer_receipts", {
    owner_id: owner,
    session_id: session,
    conversation_id: conv,
    source_revision: digest,
    audience_digest: digest,
    text_digest: digest,
    policy_digest: digest,
    commitment: digest,
    excerpts: "[]",
    references: "[]",
    kind: "invite",
    recipient_id: reader,
    delivery_id: delivery,
    expires_at: short,
    retain_until: later,
  });
  await insert("transfer_origins", {
    conversation_id: conv,
    message_id: msg,
    delivery_id: randomUUID(),
    kind: "handoff",
  });
  await insert("saved_files", {
    id: saved,
    owner_user_id: owner,
    folder: "Notes/",
    name: "example.md",
    object_key: `org/${org}/saved/${owner}/${saved}/v1`,
    size_bytes: 7,
    content_type: "text/markdown",
    sha256: digest,
  });
  const existing = await c.query(
    "select id from app.saved_folders where organization_id=$1 and owner_id=$2 and path='Notes/'",
    [org, owner],
  );
  const folder: string =
    existing.rows[0]?.id ??
    (await insert("saved_folders", { owner_id: owner, path: "Notes/", ancestors: [] }));
  await insert("saved_file_provenance", {
    owner_id: owner,
    saved_file_id: saved,
    version: 1,
    author_id: owner,
    editor_id: owner,
    digest,
    origin: "authored",
    inherited: false,
    trusted: true,
  });
  await c.query("insert into app.file_share_epochs(organization_id) values ($1) on conflict do nothing", [
    org,
  ]);
  const shareReview = {
    owner_id: owner,
    session_id: session,
    revision: 1,
    selection_digest: digest,
    audience_digest: digest,
    commitment: digest,
    expires_at: short,
  };
  const grantReview = await insert("file_share_reviews", { ...shareReview, scope: "internal" });
  const grant = await insert("file_share_grants", {
    owner_id: owner,
    review_id: grantReview,
    subject_kind: "team",
    team_id: unit,
    role: "editor",
    folder_id: folder,
    folder_generation: 1,
  });
  await insert("file_share_members", { grant_id: grant, reader_id: reader, membership_digest: digest });
  const item = await insert("file_share_items", {
    grant_id: grant,
    owner_id: owner,
    root: "saved",
    saved_file_id: saved,
    source_digest: digest,
    ancestry: [folder],
    version: 1,
  });
  await insert("file_share_edges", { grant_id: grant, item_id: item, reader_id: reader });
  await insert("file_share_edits", {
    item_id: item,
    owner_id: owner,
    editor_id: reader,
    saved_file_id: saved,
    expected_generation: 1,
    expected_version: 1,
    digest,
    bytes: 7,
    expires_at: short,
  });
  const doc = await insert("file_share_documents", {
    item_id: item,
    version: 1,
    generation: 1,
    model_id: "fixture",
    body: "Fixture",
  });
  await insert("file_share_chunks", {
    document_id: doc,
    item_id: item,
    version: 1,
    generation: 1,
    model_id: "fixture",
    chunk_no: 0,
    embedding: JSON.stringify(Array.from({ length: 1024 }, () => 1)),
    text: "Fixture",
  });
  const publicReview = await insert("file_share_reviews", { ...shareReview, scope: "public" });
  await insert("public_file_policies", { updated_by: admin, updated_at: now });
  const tokenDigest = randomUUID().replaceAll("-", "").repeat(2);
  const link = await insert("public_file_links", {
    owner_id: owner,
    review_id: publicReview,
    policy_revision: 1,
    token_digest: tokenDigest,
    set_digest: digest,
    total_bytes: 7,
    item_count: 1,
    expires_at: later,
    revoked_at: now,
  });
  await insert("public_file_items", {
    link_id: link,
    owner_id: owner,
    saved_file_id: saved,
    version: 1,
    generation: 1,
    digest,
  });
  await insert("public_file_streams", { link_id: link, bytes: 7, expires_at: short, ended_at: now });
  const generation = randomUUID();
  const job = await insert("personal_exports", {
    owner_id: owner,
    session_id: session,
    generation_id: generation,
    request_key: randomUUID(),
    request_digest: digest,
    selection_digest: digest,
    categories: ["files"],
    cutoff: now,
    deadline_at: later,
    included: 1,
    excluded: "[]",
    status: "cancelled",
    reason: "cancelled",
    retired_at: now,
  });
  const binding = { export_id: job, generation_id: generation };
  await insert("personal_export_items", {
    ...binding,
    ordinal: 1,
    source_kind: "saved",
    source_id: saved,
    revision_digest: digest,
    provenance_digest: digest,
    permission_digest: digest,
  });
  const attempt = await insert("personal_export_attempts", {
    ...binding,
    attempt_no: 1,
    lease_id: randomUUID(),
    created_at: past,
    heartbeat_at: past,
    lease_until: now,
    finished_at: now,
    result: "cancelled",
  });
  const part = await insert("personal_export_parts", {
    ...binding,
    attempt_id: attempt,
    part_no: 1,
    bytes: 7,
    digest,
    created_at: past,
    write_until: now,
  });
  await insert("personal_export_receipts", {
    ...binding,
    owner_id: owner,
    session_id: session,
    inventory_digest: digest,
    digest,
    created_at: past,
    expires_at: now,
    revoked_at: now,
  });
  await insert("personal_export_tombstones", {
    part_id: part,
    attempt_id: attempt,
    generation_id: generation,
    verify_after: short,
    retry_at: now,
  });
  return {
    org,
    owner,
    reader,
    peer,
    admin,
    reviewer,
    otherReviewer,
    session,
    actor,
    team,
    unit,
    conv,
    msg,
    event,
    server,
    approval,
    mandate,
    rule,
    prediction,
    receipt,
    saved,
    folder,
    grant,
    item,
    link,
    tokenDigest,
    job,
    generation,
    attempt,
    part,
  };
}
export type DelgFixture = Awaited<ReturnType<typeof seedDelgTenant>>;
export function delgDatabase() {
  let db: TestDatabase, m: pg.Client, app: TenantDb, a: DelgFixture, b: DelgFixture;
  beforeAll(async () => {
    db = await startTestDatabase();
    m = new pg.Client(db.migratorUrl);
    await m.connect();
    app = createTenantDb(db.appUrl, { max: 4 });
    a = await seedDelgTenant(m);
    b = await seedDelgTenant(m);
  }, 180_000);
  afterAll(async () => {
    await app?.close();
    await m?.end();
    await db?.stop();
  });
  function as<T>(userId: string | null, fn: (tx: Tx) => Promise<T>, f = a, sessionId: string | null = null) {
    return app.withTenant({ organizationId: f.org, userId, sessionId }, fn);
  }
  return () => ({ db, m, app, a, b, as });
}
