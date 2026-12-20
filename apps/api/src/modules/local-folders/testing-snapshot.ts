import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  canonicalJson,
  FolderCommand,
  type FolderGeneration,
  FolderTransferStatus,
  OCW_MCP_PROTOCOL,
  type WorkspaceMcpCapability,
} from "@ocw/contracts";
import {
  type FolderExportSelection,
  type FolderExportStart,
  FolderPreflight,
} from "@ocw/contracts/folder-native";
import { expect } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { eventually, FakeDevice } from "../../testing-device";
import { startTestStorage } from "../../testing-storage";
import { CODEX_CATALOG, invite, pairDevice, shareDevice } from "../../testing-workzone";
import { poolTokenAad } from "../account-pool";
import { type FolderTraceOptions, folderStack } from "./testing";

export async function snapshotStack(
  options: FolderTraceOptions & {
    shared?: boolean;
    workspace?: boolean;
    snapshot?: { data: Buffer; baseline: string; files: number };
  } = {},
) {
  const store = await startTestStorage();
  const f = await folderStack(store.env, options.allowBot ?? false, options).catch(async (err) => {
    await store.stop();
    throw err;
  });
  const close = async () => {
    try {
      await f.close();
    } finally {
      await store.stop();
    }
  };
  try {
    const operator = options.shared
      ? await invite(f.stack, f.admin, "operator@example.test", "Operator", "developer")
      : { client: f.owner, userId: f.ownerId };
    const service = await pairDevice(f.stack, operator.client, "Studio");
    if (options.shared) await shareDevice(operator.client, service.deviceId, f.ownerId);
    const serviceOptions = {
      host: "service" as const,
      isolatedServer: true,
      ...(options.workspace
        ? {
            workspaceMcp: {
              version: 1,
              protocol: OCW_MCP_PROTOCOL,
              runtimes: ["codex"],
            } satisfies WorkspaceMcpCapability,
          }
        : {}),
      modelProxy: 1 as const,
      accountPool: 1 as const,
      folders: {
        service: {
          version: 1 as const,
          isolated: true as const,
          supervised: true as const,
          proxyOnly: true as const,
          runtimes: ["codex" as const],
        },
      },
    };
    const connectService = async () => {
      const host = await f.connect(serviceOptions, service.token);
      host.send({
        type: "capabilities",
        catalogs: [CODEX_CATALOG],
        fullAccessOptIn: false,
        isolatedServer: true,
        ...(serviceOptions.workspaceMcp ? { workspaceMcp: serviceOptions.workspaceMcp } : {}),
      });
      await eventually(
        async () =>
          (
            await f.seed.query(
              "select jsonb_array_length(runtime_catalog) as n from app.devices where id=$1",
              [service.deviceId],
            )
          ).rows[0].n === 1,
      );
      return host;
    };
    const host = await connectService();
    const serviceJwt = await FakeDevice.exchange(f.stack.baseUrl, service.token);
    const addPayer = async () => {
      const id = randomUUID();
      const secret = await f.core.db.withTenant(f.tenant, (tx) =>
        f.core.secrets.putSealed(tx, {
          name: "account_pool:" + id,
          kind: "pool_token",
          provider: "openai",
          value: JSON.stringify({ accessToken: "synthetic-" + randomUUID(), refreshToken: randomUUID() }),
          aad: poolTokenAad(f.organizationId, id),
        }),
      );
      await f.seed.query(
        "insert into app.account_pool_accounts (id,organization_id,provider,kind,label,secret_id) values ($1,$2,'chatgpt','server_chatgpt',$3,$4)",
        [id, f.organizationId, "Synthetic pool " + id.slice(0, 5), secret],
      );
      return id;
    };
    const headers = (serviceSide: boolean) => ({
      authorization: "Bearer " + (serviceSide ? serviceJwt : f.jwt),
      "x-ocw-folder-link": f.hub.folderConnection(serviceSide ? service.deviceId : f.deviceId)?.id ?? "",
    });
    const server = (route: string, body: unknown) =>
      fetch(f.stack.baseUrl + "/api/v1/runtime/local-folders/" + route, {
        method: "POST",
        headers: { ...headers(true), "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const selection = (overrides: Partial<FolderExportSelection> = {}): FolderExportSelection => ({
      startId: randomUUID(),
      folderId: f.folderId,
      revision: 1,
      originDeviceId: f.deviceId,
      serviceDeviceId: service.deviceId,
      runtime: "codex",
      model: "gpt-6.1-sol",
      source: { kind: "archive" },
      ...overrides,
    });
    const data = options.snapshot?.data ?? randomBytes(2304),
      sha256 = createHash("sha256").update(data).digest("hex");
    const authorize = async (choice = selection()): Promise<FolderExportStart> => {
      const response = await f.post("snapshots/preflight", choice);
      expect(response.status).toBe(200);
      const { serviceOwnerId, audienceHash, payerHash, targetHash } = FolderPreflight.parse(
        await response.json(),
      );
      return {
        ...choice,
        serviceOwnerId,
        audienceHash,
        payerHash,
        targetHash,
        consentHash: sha256Hex(randomUUID()),
        baseline: options.snapshot?.baseline ?? sha256Hex("synthetic"),
        sha256,
        bytes: data.length,
        files: options.snapshot?.files ?? 2,
      };
    };
    const reserve = async (intent: FolderExportStart) => {
      const answer = await f.post("snapshots/start", intent);
      expect(answer.status).toBe(200);
      const started = (await answer.json()) as { generation: number; preparationId: string; startId: string };
      const incoming = await f.origin.next((frame) => {
        if (frame.kind !== "folder.command") return false;
        const candidate = FolderCommand.safeParse(frame.payload);
        return (
          candidate.success &&
          candidate.data.action === "freeze" &&
          candidate.data.generation.preparationId === started.preparationId
        );
      });
      const cmd = FolderCommand.parse(incoming.payload);
      if (cmd.action !== "freeze") throw Error("Missing freeze");
      expect(cmd.generation.preparationId).toEqual(started.preparationId);
      const generation = cmd.generation;
      const proof = { generation, baseline: intent.baseline, sha256, consentHash: intent.consentHash };
      const route = "snapshots/" + cmd.operationId + "/";
      return { started, cmd, generation, proof, route };
    };
    async function stream(
      serviceSide: boolean,
      operationId: string,
      generation: FolderGeneration,
      payload?: Buffer,
      expected = data,
    ) {
      const path = "transfers/" + operationId;
      const response = await (serviceSide ? server : f.post)(path + "/prepare", { generation });
      expect(response.status).toBe(200);
      const { transfer } = FolderTransferStatus.parse(await response.json());
      const result = await fetch(f.stack.baseUrl + "/api/v1/runtime/local-folders/" + path, {
        method: payload ? "PUT" : "GET",
        headers: {
          ...headers(serviceSide),
          "x-ocw-folder-claim": transfer.claimId,
          "x-ocw-folder-digest": sha256Hex(canonicalJson(transfer)),
          ...(payload ? { "content-type": "application/octet-stream" } : {}),
        },
        ...(payload ? { body: new Uint8Array(payload) } : {}),
      });
      expect(result.status).toBe(200);
      const bytes = Buffer.from(await result.arrayBuffer());
      if (!payload) expect(bytes.equals(expected)).toBe(true);
      return transfer;
    }
    const dispatch = async (intent: FolderExportStart) => {
      const prep = await reserve(intent);
      expect((await f.post(prep.route + "frozen", prep.proof)).status).toBe(200);
      await stream(false, prep.cmd.operationId, prep.generation, data);
      expect((await f.post(prep.route + "dispatch", prep.proof)).status).toBe(200);
      const stage = FolderCommand.parse(
        (
          await host.next((frame) => {
            if (frame.kind !== "folder.command") return false;
            const candidate = FolderCommand.safeParse(frame.payload);
            return (
              candidate.success &&
              candidate.data.action === "stage" &&
              candidate.data.generation.preparationId === prep.generation.preparationId
            );
          })
        ).payload,
      );
      if (stage.action !== "stage") throw Error("Missing stage");
      return { ...prep, stage };
    };
    const bind = async (choice = selection()) => {
      const payer = await addPayer();
      const intent = await authorize(choice),
        prep = await dispatch(intent);
      const { stage, generation } = prep;
      const download = await stream(true, stage.operationId, generation);
      await eventually(
        async () =>
          !!(
            await f.seed.query("select completed_at from app.local_folder_transfers where id=$1", [
              download.claimId,
            ])
          ).rows[0].completed_at,
      );
      const staged = {
        kind: "staged",
        generation,
        stageId: stage.operationId,
        baseline: intent.baseline,
        sha256: intent.sha256,
      };
      expect((await server(`stages/${stage.operationId}/staged`, staged)).status).toBe(200);
      const row = (
        await f.seed.query("select id,project_id from app.work_sessions where folder_preparation_id=$1", [
          generation.preparationId,
        ])
      ).rows[0] as { id: string; project_id: string };
      const start = await host.command("session.start", row.id);
      return {
        ...prep,
        intent,
        payer,
        staged,
        session: row.id,
        project: row.project_id,
        start,
        execution: { ...generation, phase: "execution" as const, sessionId: row.id },
      };
    };
    return {
      ...f,
      operator,
      bind,
      store,
      close,
      host,
      service,
      serviceOptions,
      connectService,
      addPayer,
      headers,
      server,
      selection,
      data,
      sha256,
      authorize,
      reserve,
      stream,
      dispatch,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
export type SnapshotStack = Awaited<ReturnType<typeof snapshotStack>>;
