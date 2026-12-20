import { EventTypes, FileShareChanged, FileShareRevoke, Id, SharedFile } from "@ocw/contracts";
import { withSavepoint } from "@ocw/db";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { flushShareChanges } from "../../lib/share-changes";
import { TestClient } from "../../testing";
import { type ConvSubscription, subscribeTopic } from "../../testing-ai";
import {
  incomingApi,
  makeNote,
  sendShare,
  shareApi,
  shareFile,
  sharingFixture,
  sharingTeam,
} from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("publishes opaque per-user invalidations after commit only and replays them after membership loss", async () => {
  const f = get(),
    {
      baseUrl,
      built: { core },
    } = f.stack;
  const inv = await ok(
    f.victor.request("POST", "/api/v1/invitations", { email: "peer@example.test", role: "standard" }),
  );
  const peer = new TestClient(baseUrl);
  const peerId = Id.parse(
    (
      await ok(
        peer.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
          name: "Peer",
          password: "another-long-password",
        }),
      )
    ).user.id,
  );
  const sockets: ConvSubscription[] = [];
  async function listen(c: TestClient, id: string, after?: number) {
    const result = await subscribeTopic(baseUrl, c, `user:${id}`, after);
    sockets.push(result);
    expect(result.outcome).toBe("subscribed");
    return result;
  }
  const changes = (socket: ConvSubscription) => socket.durable(EventTypes.fileShareChanged);
  const at = async (socket: ConvSubscription, n: number) => {
    await socket.waitFor(() => changes(socket).length >= n);
    return changes(socket)[n - 1]!;
  };
  const team = await sharingTeam(f);
  const file = await makeNote(f.sam, "Sensitive title.txt", "", "Private before sharing.");
  try {
    const removed = await listen(f.alex, f.alexId),
      editor = await listen(f.victor, f.victorId),
      issuer = await listen(f.sam, f.samId),
      bystander = await listen(peer, peerId),
      foreign = await listen(f.eve, f.eveId);
    await sendShare(f.sam, shareFile(file, team.subject));
    const first = await at(removed, 1);
    const grant = FileShareRevoke.parse(
      await sendShare(f.sam, shareFile(file, { kind: "person", id: f.victorId }, "editor")),
    );
    await at(editor, 1);
    const session = Id.parse(
      (
        await f.su.query("select id from auth.session where user_id=$1 and active_organization_id=$2", [
          f.samId,
          f.orgA,
        ])
      ).rows[0]?.id,
    );
    await core.db.withTenant({ organizationId: f.orgA, userId: f.samId, sessionId: session }, async (tx) => {
      await withSavepoint(
        tx,
        async (sp) => {
          const rows = await sp.execute(
            sql`select app.reduce_file_share(${grant.grantId},${grant.revision},false) as revision`,
          );
          expect(rows.rows[0]?.revision).toBe(grant.revision + 1);
          await flushShareChanges(sp, core.realtime);
          return false;
        },
        (value) => value,
      );
    });
    const { ref } = SharedFile.parse((await ok(f.victor.request("GET", incomingApi))).items[0]);
    await ok(
      f.victor.request("PATCH", `${incomingApi}/${ref.itemId}`, {
        ref,
        expectedVersion: ref.version,
        content: "Updated for both readers.",
      }),
    );
    await at(editor, 2);
    await at(removed, 2);
    expect([200, 204]).toContain((await team.remove()).status);
    await at(removed, 3);
    await team.add();
    expect((await ok(f.alex.request("GET", incomingApi))).items).toEqual([]);
    expect((await ok(f.victor.request("GET", incomingApi))).items).toMatchObject([
      { role: "editor", ref: { version: 2 } },
    ]);
    await ok(f.sam.request("POST", `${shareApi}/revoke`, grant));
    await at(editor, 3);
    await at(issuer, 5);
    const replay = await listen(f.alex, f.alexId, first.seq);
    await at(replay, 2);
    expect(changes(replay)).toEqual(changes(removed).slice(1));
    expect(changes(bystander)).toEqual([]);
    expect(changes(foreign)).toEqual([]);
    const revisions = new Set<string>();
    for (const [socket, id, count] of [
      [editor, f.victorId, 3],
      [issuer, f.samId, 5],
      [removed, f.alexId, 3],
    ] as const) {
      const frames = changes(socket);
      expect(frames).toHaveLength(count);
      for (const frame of frames) {
        const data = FileShareChanged.parse(frame.data);
        expect(frame).toEqual({
          op: "ev",
          type: EventTypes.fileShareChanged,
          topic: `user:${id}`,
          seq: expect.any(Number),
          data,
        });
        expect(Object.keys(data)).toEqual(["revision"]);
        expect(revisions.has(data.revision)).toBe(false);
        revisions.add(data.revision);
      }
    }
    const durable = await f.su.query("select stream_id,payload from app.stream_events where type=$1", [
      EventTypes.fileShareChanged,
    ]);
    expect(durable.rows).toHaveLength(revisions.size);
    for (const row of durable.rows) {
      expect([f.victorId, f.alexId, f.samId].map((id) => `user:${id}`)).toContain(row.stream_id);
      expect(revisions.has(FileShareChanged.parse(row.payload).revision)).toBe(true);
    }
  } finally {
    for (const socket of sockets) socket.close();
  }
}, 120000);
