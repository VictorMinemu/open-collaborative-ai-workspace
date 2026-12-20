import {
  KEY_IMPORT_LIMITS as cap,
  Id,
  IdParams,
  KEY_IMPORT_RECEIPT,
  KEY_IMPORT_SELECTION,
  KeyImportPreview,
  KeyImportResult,
  KeyImportSelection,
  Ok,
} from "@ocw/contracts";
import type { FastifyError, FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { badRequest, HttpError } from "../../lib/errors";
import { privatePerson } from "../identity";
import { type PermissionService, userResource } from "../organization";
import { cancelKeyImport, confirmKeyImport, type ImportDeps, previewKeyImport } from "./import";

const root = "/keychain/import";
const tags = ["keychain"];
const config = { authz: "user" as const };
const invalid = () => badRequest("Check the selected export.", "key_import_invalid");

export function registerImportRoutes(app: App, core: Core, perms: PermissionService, deps: ImportDeps) {
  async function owner(req: FastifyRequest) {
    const { userId } = await privatePerson(core, req);
    await core.db.withTenant(tenant(req), (tx) =>
      perms.assertCan(req, tx, "account.manage", userResource(userId, userId)),
    );
  }
  app.delete(
    `${root}/:id`,
    {
      config,
      preHandler: [core.identity.requireUser, owner],
      schema: { tags, params: IdParams, response: { 200: Ok } },
    },
    async (req) => cancelKeyImport(core, req, req.params.id),
  );
  app.register(async (raw) => {
    const scope = raw as unknown as App;
    const type = "application/octet-stream";
    scope.removeAllContentTypeParsers();
    // Fastify's buffer parser checks both declared length and actual chunks
    // before appending, and rejects a mismatch independently of this header.
    scope.addContentTypeParser(type, { parseAs: "buffer", bodyLimit: cap.inputBytes }, (_req, body, done) =>
      done(null, body),
    );
    scope.setErrorHandler(async (error: FastifyError, _req, reply) => {
      if (!(error instanceof HttpError) && error.statusCode === 413)
        return reply
          .status(413)
          .send({ error: { code: "key_import_too_large", message: "Choose an export up to 2 MiB." } });
      if (!(error instanceof HttpError) && error.statusCode === 400) throw invalid();
      throw error;
    });
    async function check(req: FastifyRequest) {
      await owner(req);
      if (req.headers["content-type"] !== type || req.headers["content-encoding"] !== undefined)
        throw new HttpError(415, "key_import_type", "Choose an uncompressed JSON export.");
    }
    const route = { config, onRequest: [core.identity.requireUser, check], bodyLimit: cap.inputBytes };
    async function direct<T>(req: FastifyRequest, handle: (bytes: Buffer) => Promise<T>) {
      const bytes = req.body;
      if (!Buffer.isBuffer(bytes)) throw invalid();
      try {
        return await handle(bytes);
      } finally {
        bytes.fill(0);
      }
    }
    scope.post(
      `${root}/preview`,
      { ...route, schema: { tags, response: { 200: KeyImportPreview } } },
      async (req) => direct(req, (bytes) => previewKeyImport(core, req, deps, bytes)),
    );
    scope.post(
      `${root}/confirm`,
      { ...route, schema: { tags, response: { 200: KeyImportResult } } },
      async (req) =>
        direct(req, async (bytes) => {
          const id = Id.safeParse(req.headers[KEY_IMPORT_RECEIPT]);
          const input = req.headers[KEY_IMPORT_SELECTION];
          const ids = KeyImportSelection.safeParse(typeof input === "string" ? input.split(",") : null);
          if (!id.success || !ids.success) throw invalid();
          return confirmKeyImport(core, req, deps, bytes, id.data, ids.data);
        }),
    );
  });
}
