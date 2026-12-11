import { type APIRequestContext, expect } from "@playwright/test";
import type {
  FakeMcpRegistryControl,
  FakeMcpRegistryState,
} from "../../infra/fake-model/fake-mcp-registry.mjs";
import { ADMIN } from "../tests/env";
import { type Actor, apiAs, ensureMember } from "./actors";
import { FAKE_MCP_HOST, FAKE_URL } from "./bot-tools";

/**
 * 07.26-17 (D-25, D-26, D-29, D-42): the connector journeys' shared setup (plans 35-39 import it read-only): an
 * organization admin for the `mcp.manage` steps, Holded in the catalog the way an admin registers it, and the fake
 * official MCP registry's counters and switch (infra/fake-model/fake-mcp-registry.mjs, `/registry/__control`).
 */

/** An organization admin of the 07.26 journeys (`mcp.manage` is an admin grain), created on first use. */
export const SAM_ADMIN: Actor = {
  name: "Sam Admin",
  email: "sam-admin-0726@ocw.test",
  password: "sam-admin-e2e-password-123",
};

/** `SAM_ADMIN` made an admin member (`ensureMember`, idempotent), his API context and his user id. */
export async function samAdminApi(): Promise<{ samAdmin: APIRequestContext; samAdminId: string }> {
  const admin = await apiAs(ADMIN);
  const samAdminId = await ensureMember(admin, SAM_ADMIN, "admin");
  await admin.dispose();
  return { samAdmin: await apiAs(SAM_ADMIN), samAdminId };
}

/** The catalog entry `seedHoldedCatalog` creates. */
export interface CatalogServer {
  id: string;
  name: string;
  safeName: string;
}

/**
 * Holded in the organization catalog, recreated: every server named "Holded" is removed (members' connections with
 * it), then registered as an admin would, on the fake MCP (`http://<FAKE_MCP_HOST>/mcp`, streamable HTTP) with each
 * member's own key (`per_member_secret`, sent as `Authorization: Bearer <key>`). Grants nothing and records no tools:
 * each spec does that for its own bots.
 */
export async function seedHoldedCatalog(admin: APIRequestContext): Promise<CatalogServer> {
  const listed = await admin.get("/api/v1/mcp-servers");
  expect(listed.ok(), `list MCP servers: ${listed.status()}`).toBe(true);
  const { servers } = (await listed.json()) as { servers: CatalogServer[] };
  for (const s of servers.filter((x) => x.name === "Holded")) {
    const res = await admin.delete(`/api/v1/mcp-servers/${s.id}?clearConnections=true`);
    expect(res.ok(), `remove Holded ${s.id}: ${res.status()}`).toBe(true);
  }
  const res = await admin.post("/api/v1/mcp-servers", {
    data: {
      name: "Holded",
      transport: "streamable-http",
      url: `http://${FAKE_MCP_HOST}/mcp`,
      authMode: "per_member_secret",
      memberHeaderName: "Authorization",
      memberHeaderPrefix: "Bearer ",
    },
  });
  expect(res.ok(), `register Holded: ${res.status()} ${await res.text()}`).toBe(true);
  const { id, name, safeName } = (await res.json()) as CatalogServer;
  return { id, name, safeName };
}

/** The fake registry's control URL, or a clear failure when the fake server is not running. */
function registryControlUrl(): string {
  expect(FAKE_URL, "OCW_E2E_FAKE_URL (the fake ERP) is set by scripts/e2e-isolated.sh").not.toBe("");
  return `${FAKE_URL.replace(/\/+$/u, "")}/registry/__control`;
}

/** The fake registry's state: its mode, the searches since the last reset (`hits`) and the last 50 queries. */
export async function registryHits(): Promise<FakeMcpRegistryState> {
  const res = await fetch(registryControlUrl());
  expect(res.ok, `GET /registry/__control: ${res.status}`).toBe(true);
  return (await res.json()) as FakeMcpRegistryState;
}

/** Changes the fake registry (`{ reset: true }`, `{ mode: "fail", status: 503 }`, …) and returns its new state. */
export async function registryControl(body: FakeMcpRegistryControl): Promise<FakeMcpRegistryState> {
  const res = await fetch(registryControlUrl(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.ok, `POST /registry/__control: ${res.status}`).toBe(true);
  return (await res.json()) as FakeMcpRegistryState;
}
