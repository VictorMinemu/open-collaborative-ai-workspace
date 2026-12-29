import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import {
  CreatePersonalBotResponse,
  Id,
  type PersonalExportCategory,
  PersonalExportReceipt,
  type PersonalExportRequest,
  PersonalExportStatus,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { type TestClient, WEB_ORIGIN } from "./testing";
import { endInterviewForTest } from "./testing-onboarding";
import type { SandboxStack } from "./testing-sandbox";
import { ok } from "./testing-tool-approvals";

export async function exportPersona(f: SandboxStack) {
  const { agent, dmId } = CreatePersonalBotResponse.parse(
    (await f.sam.request("POST", "/api/v1/agents/personal", {})).body,
  );
  await ok(f.cell(`/agents/${agent.id}/status`, { status: "ready" }));
  await endInterviewForTest(f.su, agent.id);
  return { agentId: agent.id, dmId };
}
export async function exportMemory(f: SandboxStack, agentId: string) {
  const { id } = await ok(f.sam.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId }));
  const add = async (path: string, content = "Review priorities on Monday.") =>
    Id.parse((await ok(f.sam.request("POST", `/api/v1/memory/scopes/${id}/files`, { path, content }))).id);
  return { scopeId: Id.parse(id), add };
}
export async function exportSkill(f: SandboxStack) {
  const slug = `inventory-${randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const response = await f.sam.request("POST", "/api/v1/skills", {
    name: slug,
    title: "Inventory notes",
    description: "Reconcile warehouse notes.",
    body: "# Inventory notes\n\nCompare the items on the two lists.\n",
  });
  if (response.status !== 201) throw new Error(`Skill creation returned ${response.status}`);
  return Id.parse(response.body?.skillId);
}
export async function withExportOwner<T>(
  f: SandboxStack,
  fn: (tx: Tx) => Promise<T>,
  userId: string | null = f.samId,
  organizationId = f.orgA,
) {
  const sessionId = userId
    ? Id.parse(
        (
          await f.su.query(
            "select id from auth.session where user_id=$1 and active_organization_id=$2 order by expires_at desc limit 1",
            [userId, organizationId],
          )
        ).rows[0]?.id,
      )
    : null;
  return f.stack.built.core.db.withTenant({ organizationId, userId, sessionId }, fn);
}

type ExportOwner = { client: TestClient; userId: string };
const defaultOwner = (f: SandboxStack): ExportOwner => ({ client: f.sam, userId: f.samId });
export const exportUrl = "/api/v1/me/exports";
export async function queueExport(
  f: SandboxStack,
  categories: PersonalExportCategory[] = ["files"],
  selected?: PersonalExportRequest["selected"],
  actor: ExportOwner = defaultOwner(f),
) {
  const job = PersonalExportStatus.parse(
    await ok(
      actor.client.request("POST", exportUrl, { idempotencyKey: randomUUID(), categories, selected }),
      202,
    ),
  );
  const [stored] = (
    await f.su.query("select generation_id from app.personal_exports where id=$1 and owner_id=$2", [
      job.id,
      actor.userId,
    ])
  ).rows;
  const ticket = { organizationId: f.orgA, exportId: job.id, generationId: Id.parse(stored?.generation_id) };
  const url = `${exportUrl}/${job.id}`;
  const inspect = async () => PersonalExportStatus.parse(await ok(actor.client.request("GET", url)));
  const cancel = async () =>
    PersonalExportStatus.parse(await ok(actor.client.request("POST", `${url}/cancel`, {})));
  return { job, ticket, url, inspect, cancel };
}
export async function builtParts(f: SandboxStack, exportId: string) {
  const { rows } = await f.su.query(
    `select p.organization_id as "organizationId",p.export_id as "exportId",p.generation_id as "generationId",
   p.attempt_id as "attemptId",p.id as "partId",p.part_no as "partNo",p.bytes,p.digest
   from app.personal_export_parts p join app.personal_exports e on e.id=p.export_id and e.published_attempt_id=p.attempt_id
    where p.export_id=$1 order by p.part_no`,
    [exportId],
  );
  return rows;
}

export async function readyExport(
  f: SandboxStack,
  categories: PersonalExportCategory[] = ["files"],
  actor: ExportOwner = defaultOwner(f),
) {
  const owner = await queueExport(f, categories, undefined, actor);
  await f.stack.built.core.jobs.drain("personal_export.build");
  const current = await owner.inspect();
  if (current.status !== "ready") throw new Error(`Expected ready, received ${current.status}`);
  const issue = async () =>
    PersonalExportReceipt.parse(await ok(actor.client.request("POST", `${owner.url}/receipt`, {})));
  const deliver = async (
    receipt: string,
    user: TestClient = actor.client,
    options: { headers?: Record<string, string>; body?: string; query?: string; signal?: AbortSignal } = {},
  ) => {
    const body = options.body ?? `receipt=${receipt}`;
    return new Promise<Response>((resolve, reject) => {
      const request = httpRequest(
        `${f.stack.baseUrl}${owner.url}/download${options.query ?? ""}`,
        {
          method: "POST",
          ...(options.signal ? { signal: options.signal } : {}),
          headers: {
            cookie: user.cookieHeader,
            origin: WEB_ORIGIN,
            "content-type": "application/x-www-form-urlencoded",
            "content-length": String(Buffer.byteLength(body)),
            "sec-fetch-mode": "navigate",
            "sec-fetch-site": "same-site",
            "sec-fetch-dest": "iframe",
            ...options.headers,
          },
        },
        (response) => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(response.headers))
            if (typeof value === "string") headers.set(key, value);
          const data: Buffer[] = [];
          response.on("error", reject);
          response.on("data", (chunk: Buffer) => {
            data.push(chunk);
          });
          response.on("end", () =>
            resolve(new Response(Buffer.concat(data), { headers, status: response.statusCode ?? 500 })),
          );
        },
      );
      request.on("error", reject);
      request.end(body);
    });
  };
  return { ...owner, current, issue, deliver };
}
