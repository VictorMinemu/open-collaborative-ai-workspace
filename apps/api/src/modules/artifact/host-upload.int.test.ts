import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionArtifactUploadInstruction, SessionArtifactUploadRequest } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createArtifactUploader } from "../../../../local-runtime/src/artifact-upload";
import { prepareSessionArtifact } from "../../../../local-runtime/src/session-artifact";
import { SessionInventory } from "../../../../local-runtime/src/session-inventory";
import { fixtureArtifactKeys, startArtifactStorage } from "../../testing-artifact-storage";
import { createSessionArtifactStorage, type SessionArtifactCandidate } from "./session-storage";

let fixture: Awaited<ReturnType<typeof startArtifactStorage>>;
beforeAll(async () => {
  fixture = await startArtifactStorage();
}, 120_000);
afterAll(async () => {
  await fixture?.stop();
}, 120_000);

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const type = "application/octet-stream";

it.each([true, false])(
  "uses only the authorized signed staging object with trusted storage set to %s",
  async (trusted) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "artifact-host-")));
    const checkout = {
      revision: { kind: "non_git" } as const,
      physical: { cwd, root: cwd, git: false },
      assertCurrent: async () => {},
    };
    const files = new SessionInventory(cwd, checkout);
    const keys = fixtureArtifactKeys();
    const document = Buffer.from(`# Synthetic result\n${"An ordinary line.\n".repeat(4096)}`);
    const scope = {
      organizationId: randomUUID(),
      sessionId: randomUUID(),
      transferId: randomUUID(),
      sizeBytes: document.length,
      sha256: digest(document),
    };
    const open = () =>
      createSessionArtifactStorage(fixture.env, fixture.secrets, {
        mode: "encrypted_only",
        maxBytes: document.length,
        keys,
      })!;
    const owner = open();
    const stagingId = randomUUID();
    const candidateId = randomUUID();
    const attemptId = randomUUID();
    const session = { sessionId: scope.sessionId, cwd, checkout, files };
    const token = randomUUID();
    const before = fixture.counts.puts;
    let issued = 0;
    let replay: (() => Promise<number>) | undefined;
    const candidates: SessionArtifactCandidate[] = [];
    const stage = await owner.prepare(scope, stagingId);
    const workspace = createServer(async (req, res) => {
      try {
        if (
          req.method !== "POST" ||
          req.url !== `/api/v1/runtime/artifacts/${scope.transferId}/upload` ||
          req.headers.authorization !== `Bearer ${token}` ||
          issued !== 0
        )
          throw Error();
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 2048) throw Error();
        }
        const claim = SessionArtifactUploadRequest.parse(JSON.parse(body));
        if (
          claim.attemptId !== attemptId ||
          claim.manifest.sizeBytes !== scope.sizeBytes ||
          claim.manifest.sha256 !== scope.sha256 ||
          claim.manifest.contentType !== "text/markdown" ||
          claim.manifest.policyRevision !== 1
        )
          throw Error();
        await owner.issue(scope, stage, 30, async (put, key) => {
          const instruction = SessionArtifactUploadInstruction.parse({
            ...put,
            version: 1,
            method: "PUT",
            key: key.toString("base64"),
            stagingId,
            attemptId,
            sessionId: scope.sessionId,
            transferId: scope.transferId,
            manifest: claim.manifest,
          });
          replay = () => fixture.put(put.url, Buffer.alloc(document.length + 29), type);
          issued++;
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(instruction));
        });
      } catch {
        res.writeHead(403).end();
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        workspace.once("error", reject);
        workspace.listen(0, "127.0.0.1", resolve);
      });
      const signal = new AbortController().signal;
      const path = "result.md";
      writeFileSync(join(cwd, path), document);
      const lookup = await files.lookup({ kind: "search", prefix: path }, signal, () => true);
      if (!lookup.ok || lookup.files.length !== 1) throw Error("Missing host selection");
      const selection = lookup.files[0]!;
      const command = {
        transferId: scope.transferId,
        sessionId: scope.sessionId,
        policyRevision: 1,
        selectionIdentity: selection.identity,
        checkoutGeneration: files.generation,
        expiresAt: new Date(Date.now() + 90_000).toISOString(),
      };
      const upload = createArtifactUploader({
        serverUrl: `http://127.0.0.1:${(workspace.address() as AddressInfo).port}`,
        deviceJwt: async () => token,
        authority: {
          transferId: scope.transferId,
          sessionId: scope.sessionId,
          organizationId: scope.organizationId,
          stagingId,
          attemptId,
          policyRevision: 1,
          storageOrigin: fixture.origin,
          bucket: fixture.env.OCW_S3_BUCKET,
          expiresAt: command.expiresAt,
        },
        ca: trusted ? fixture.ca : Buffer.alloc(0),
      });
      const result = await prepareSessionArtifact({
        signal,
        command,
        selection,
        active: () => session,
        contentType: "text/markdown",
        authorize: async () => ({ ...command, mode: "encrypted_only", maxBytes: document.length }),
        upload,
      });
      expect(issued).toBe(1);
      expect(fixture.counts.unexpectedHeaders).toBe(0);
      expect(fixture.counts.refused).toBe(0);
      const raw = fixture.objects();
      const stagedPath = `session-artifacts/staging/${stagingId}`;
      if (!trusted) {
        expect(result.ok === false && result.error === "transfer_failed").toBe(true);
        expect(fixture.counts.puts).toBe(before);
        expect(await raw.head(stagedPath)).toBeNull();
        return;
      }
      expect(fixture.counts.puts).toBe(before + 1);
      expect(result.ok && result.manifest.sha256 === scope.sha256).toBe(true);
      const wire = Buffer.from(await raw.rangeGet(stagedPath, document.length + 30));
      expect(wire.length).toBe(document.length + 29);
      expect(wire[0]).toBe(1);
      expect(wire.includes(document.subarray(0, 32))).toBe(false);
      const candidate = await owner.freeze(
        scope,
        stage,
        async (record) => {
          candidates.push(record);
        },
        candidateId,
      );
      expect(candidates.length).toBe(1);
      expect(candidate.id === candidateId).toBe(true);
      expect(await replay?.()).toBe(200);
      const reopened = open();
      const content = await reopened.read(scope, candidate);
      try {
        expect(digest(content) === scope.sha256).toBe(true);
      } finally {
        content.fill(0);
      }
      wire[wire.length - 1] = wire[wire.length - 1]! ^ 1;
      await raw.put(`session-artifacts/candidate/${candidate.id}`, wire, type);
      await expect(reopened.readRange(scope, candidate, 0, 1)).rejects.toThrow(
        "Protected session artifact unavailable",
      );
    } finally {
      workspace.closeAllConnections();
      await new Promise<void>((resolve) => workspace.close(() => resolve()));
      files.retire();
      document.fill(0);
      rmSync(cwd, { recursive: true, force: true });
      try {
        for (const item of [stage, ...candidates]) await owner.remove(item);
      } finally {
        keys.destroy();
      }
    }
  },
  60_000,
);
