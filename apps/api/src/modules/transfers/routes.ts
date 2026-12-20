import { randomUUID } from "node:crypto";
import {
  IdParams,
  Ok,
  TransferCancel,
  TransferChoices,
  TransferChoicesRequest,
  TransferConfirm,
  TransferLinks,
  TransferPreviewRequest,
  TransferResult,
  TransferReview,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { auditedChange, reviewEvent, reviewRateLimit } from "../../lib/delegation-boundary";
import { badRequest } from "../../lib/errors";
import { privatePerson } from "../identity";
import type { ModelGateway } from "../model-gateway";
import { confirmTransfer } from "./confirm";
import { cancelTransfer, choices, previewTransfer } from "./preview";
import { reviewedLinks } from "./references";

export function registerTransferRoutes(app: App, core: Core, gateway: ModelGateway) {
  const tags = ["transfers"];
  const preview = reviewRateLimit(app, "preview"),
    confirm = reviewRateLimit(app, "confirm");
  const noStore = async (_: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "private, no-store");
  };
  const base = {
    config: { authz: "user" as const },
    onRequest: [noStore, core.identity.requireUser],
    bodyLimit: 32768,
    attachValidation: true,
  };
  async function run<T>(
    req: FastifyRequest,
    action: "transfer.preview" | "transfer.cancel" | "transfer.confirm",
    id: string,
    apply: (tx: Tx) => Promise<T>,
  ) {
    const event = reviewEvent(action, { resourceId: id, requesterId: authOf(req).userId });
    await privatePerson(core, req);
    if (action !== "transfer.cancel") await (action === "transfer.confirm" ? confirm : preview)(req);
    return auditedChange(core, tenant(req), event, async (tx) => {
      if (req.validationError) throw badRequest("Review the text and selection.");
      const result = await apply(tx);
      await core.audit.record(tx, event);
      return result;
    });
  }
  app.get(
    "/transfers/links/:id",
    {
      config: base.config,
      onRequest: base.onRequest,
      schema: { tags, params: IdParams, response: { 200: TransferLinks } },
    },
    async (req) => {
      await privatePerson(core, req);
      return core.db.withTenant(tenant(req), (tx) => reviewedLinks(core, req, tx, req.params.id));
    },
  );
  app.post(
    "/transfers/choices",
    { ...base, schema: { tags, body: TransferChoicesRequest, response: { 200: TransferChoices } } },
    async (req) =>
      run(req, "transfer.preview", randomUUID(), (tx) => choices(core, req, tx, req.body.source)),
  );
  app.post(
    "/transfers/preview",
    { ...base, schema: { tags, body: TransferPreviewRequest, response: { 200: TransferReview } } },
    async (req) => {
      const id = randomUUID();
      return run(req, "transfer.preview", id, (tx) => previewTransfer(core, req, tx, req.body, id));
    },
  );
  // After a lost response a status check can return only an existing result. It cannot send a draft.
  for (const action of ["confirm", "status"] as const)
    app.post(
      `/transfers/${action}`,
      { ...base, schema: { tags, body: TransferConfirm, response: { 200: TransferResult } } },
      async (req) =>
        run(req, "transfer.confirm", req.validationError ? randomUUID() : req.body.receiptId, (tx) =>
          confirmTransfer(core, gateway, req, tx, req.body, action === "status"),
        ),
    );
  app.post(
    "/transfers/cancel",
    { ...base, schema: { tags, body: TransferCancel, response: { 200: Ok } } },
    async (req) =>
      run(req, "transfer.cancel", req.validationError ? randomUUID() : req.body.receiptId, async (tx) => {
        const result = await cancelTransfer(tx, req.body);
        // A cancellation only subtracts authority from this exact user and session. It survives module withdrawal.
        markDecided(req);
        return result;
      }),
  );
}
