import { randomUUID } from "node:crypto";
import { ExternalClaim, ExternalClaimResult, ExternalGenerate, ExternalResult } from "@ocw/contracts";
import type { App } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { forbidden } from "../../lib/errors";
import type { ActiveCell, MessagingService } from "../messaging";
import { type CellPrincipal, cellOf } from "./auth";

/** A subscription grants no turn. Its lifetime fences commands arriving on a separate HTTP connection. */
export class ExternalConnections {
  private readonly live = new Map<string, { cell: CellPrincipal; open: () => boolean; session: string }>();
  attach(id: string, cell: CellPrincipal, open: () => boolean) {
    if (this.live.has(id)) return () => {};
    const connection = { cell, open, session: randomUUID() };
    this.live.set(id, connection);
    return () => {
      if (this.live.get(id) === connection) this.live.delete(id);
    };
  }
  principal(cell: CellPrincipal, id: string): ActiveCell {
    const live = this.live.get(id);
    if (
      !live?.open() ||
      live.cell.credentialId !== cell.credentialId ||
      live.cell.organizationId !== cell.organizationId ||
      live.cell.cellId !== cell.cellId
    )
      throw forbidden();
    return {
      organizationId: cell.organizationId,
      cellId: cell.cellId,
      binding: sha256Hex(JSON.stringify([cell.organizationId, cell.credentialId, id, live.session])),
      active: () => live.open() && this.live.get(id) === live,
    };
  }
}
export function registerExternal(app: App, connections: ExternalConnections, messaging: MessagingService) {
  const route = { config: { authz: "cell" as const } };
  app.post(
    "/external/generate",
    {
      ...route,
      schema: { tags: ["agent-channel"], body: ExternalGenerate, response: { 200: ExternalResult } },
    },
    async (req) => messaging.generate(connections.principal(cellOf(req), req.body.connectionId), req.body),
  );
  app.post(
    "/external/claim",
    {
      ...route,
      schema: { tags: ["agent-channel"], body: ExternalClaim, response: { 200: ExternalClaimResult } },
    },
    async (req) => messaging.claim(connections.principal(cellOf(req), req.body.connectionId), req.body),
  );
}
