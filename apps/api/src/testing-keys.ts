import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll } from "vitest";
import type { SeededTurn } from "./testing-tool-approvals";
import { type Fixture, startToolApprovalFixture, stopToolApprovalFixture } from "./testing-tool-approvals";

/** Real application and two isolated tenants. All transports and identities are local test fixtures. */
export function keysFixture(testHost?: string) {
  let fixture: Fixture;
  beforeAll(async () => {
    fixture = await startToolApprovalFixture(testHost);
  });
  afterAll(() => stopToolApprovalFixture(fixture));
  return () => fixture;
}

export const syntheticFinding = () => ["sk", "x".repeat(20)].join("-");

/** Assign independent real turns to a single task, without relying on clock sleeps or model delivery. */
export async function keysTask(f: Fixture, parent: SeededTurn, children: SeededTurn[] = []): Promise<string> {
  const id = randomUUID();
  await f.su.query(
    `insert into app.bot_tasks(id,organization_id,agent_id,conversation_id,requester_user_id,started_event_id,current_event_id,goal,max_turns,deadline_at)
    values ($1,$2,$3,$4,$5,$6,$6,'Synthetic task',10,now()+interval '1 hour')`,
    [id, f.orgA, parent.agentId, parent.conversationId, parent.userId, parent.eventId],
  );
  await f.su.query(
    "update app.agent_turns set task_id=$1 where organization_id=$2 and event_id=any($3::uuid[])",
    [id, f.orgA, [parent, ...children].map((t) => t.eventId)],
  );
  return id;
}

/** Explicit rendezvous for two transactions. The test controls both independent sides. */
export function keysBarrier() {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: () => release.resolve(),
    async pause() {
      entered.resolve();
      await release.promise;
    },
  };
}

/** Inspection stays inside the disposable process. Never send sampled data or
 * a matching value to the test reporter, even for a negative control. */
export function keysCanaries() {
  const values = {
    password: randomUUID(),
    username: randomUUID(),
    configuration: randomUUID(),
    challenge: randomUUID(),
    mailbox: randomUUID(),
    input: randomUUID(),
    key: randomUUID(),
    token: randomUUID(),
    worker: randomUUID(),
    hidden: randomUUID(),
    path: randomUUID(),
  };
  const result = {
    values,
    assertClean(...observations: unknown[]) {
      assertKeysContainment({ values }, ...observations);
    },
  };
  return result;
}

export function assertKeysContainment(
  canaries: { values: Readonly<Record<string, string>> },
  ...observations: unknown[]
) {
  const needles = Object.values(canaries.values).flatMap((v) => [
    v,
    Buffer.from(v).toString("base64"),
    Buffer.from(v).toString("base64url"),
    Buffer.from(v).toString("hex"),
    encodeURIComponent(v),
    createHash("sha256").update(v).digest("hex"),
  ]);
  const fail = () => {
    throw new Error("A protected fixture reached a public projection");
  };
  const inspect = (raw: unknown, depth = 0) => {
    if (raw instanceof Uint8Array) {
      const bytes = Buffer.from(raw);
      const decoded =
        bytes[0] === 31 && bytes[1] === 139 ? gunzipSync(bytes, { maxOutputLength: 4 * 1024 * 1024 }) : bytes;
      inspect(decoded.toString("utf8"), depth);
      return;
    }
    const sample =
      typeof raw === "string"
        ? raw
        : (JSON.stringify(raw, (_, item: unknown) => {
            if (typeof item === "bigint") return String(item);
            if (item instanceof Uint8Array) inspect(item);
            if (
              item &&
              typeof item === "object" &&
              "type" in item &&
              item.type === "Buffer" &&
              "data" in item &&
              Array.isArray(item.data)
            )
              inspect(Buffer.from(item.data));
            return item;
          }) ?? "");
    if (needles.some((v) => sample.includes(v))) fail();
    // Encoding a whole envelope changes the marker's byte alignment. Inspect
    // complete canonical fields, including compressed transport payloads.
    if (depth >= 2) return;
    for (const [token] of sample.matchAll(/[A-Za-z0-9+/_-]{24,}={0,2}/gu)) {
      const decoded = Buffer.from(token, "base64url");
      const canonical = token.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
      if (decoded.toString("base64url") === canonical) inspect(decoded, depth + 1);
    }
  };
  for (const sample of observations) inspect(sample);
}
