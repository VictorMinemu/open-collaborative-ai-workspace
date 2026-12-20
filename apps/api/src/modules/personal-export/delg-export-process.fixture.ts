import { randomBytes } from "node:crypto";
import { Id } from "@ocw/contracts";
import { z } from "zod";
import { buildApp } from "../../app";
import { loadEnv } from "../../config/env";
import { JOB_QUEUES } from "../../lib/jobs";
import { createEnvFileSecretStore } from "../../lib/secret-store";
import type { ObjectStorage } from "../artifact";
import { purgeExport } from "./cleanup";
import { buildExport } from "./worker";

const local = (protocols: string[]) =>
  z.string().refine((value) => {
    const url = URL.parse(value);
    return (
      !!url &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      !!url.port &&
      protocols.includes(url.protocol)
    );
  });
const input = z.strictObject({
  boundary: z.enum(["intent", "put", "acknowledged", "published", "removed"]),
  target: Id.optional(),
  ticket: JOB_QUEUES["personal_export.build"],
  postgres: local(["postgres:", "postgresql:"]),
  auth: local(["postgres:", "postgresql:"]),
  redis: local(["redis:"]),
  bucket: z.strictObject({
    OCW_S3_ENDPOINT: local(["http:"]),
    OCW_S3_PUBLIC_URL: local(["http:"]),
    OCW_S3_BUCKET: z.literal("ocw-attachments"),
    OCW_S3_REGION: z.literal("garage"),
    OCW_S3_ACCESS_KEY_ID: z.string().min(1),
    OCW_S3_SECRET_ACCESS_KEY: z.string().min(1),
  }),
});

async function barrier(event: string): Promise<never> {
  process.send?.(event);
  // No signal handlers or cleanup. The test observes what survived after
  // this exact process was stopped, including the storage/ledger interval.
  return new Promise<never>(() => {});
}
let stage = "validating isolated fixture";
async function exercise(message: unknown) {
  const { boundary, target, ticket, postgres, auth, redis, bucket } = input.parse(message);
  if (bucket.OCW_S3_PUBLIC_URL !== bucket.OCW_S3_ENDPOINT) throw new Error("Wrong fixture");
  const source = {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: postgres,
    AUTH_DATABASE_URL: auth,
    REDIS_URL: redis,
    OCW_JOBS_WORKER: "off",
    OCW_SETUP_TOKEN: randomBytes(32).toString("hex"),
    OCW_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    OCW_PUBLIC_WEB_URL: "http://localhost:3999",
    OCW_PUBLIC_API_URL: "http://localhost:4999",
    ...bucket,
  };
  stage = "opening isolated app";
  const built = await buildApp(loadEnv(source), {
    logger: false,
    secretStore: createEnvFileSecretStore(source),
  });
  const { core, memory, storage: garage } = built;
  if (!garage) throw new Error("Missing fixture");
  let written = "";
  let reads = 0;
  const storage: ObjectStorage = {
    ...garage,
    async put(key, body, contentType, signal) {
      if (boundary === "intent") return barrier(boundary);
      await garage.put(key, body, contentType, signal);
      written = key;
      if (boundary === "put") return barrier(boundary);
    },
    async stream(key, signal) {
      // The first stream checks the PUT before completion. The next stream
      // checks the fully acknowledged archive before the publish transaction.
      if (key === written && ++reads === 2 && boundary === "acknowledged") return barrier(boundary);
      return garage.stream(key, signal);
    },
    async remove(keys) {
      await garage.remove(keys);
      if (boundary === "removed" && target && keys.some((key) => key.endsWith(`-${target}`)))
        return barrier(boundary);
    },
  };
  stage = boundary === "removed" ? "removing dedicated part" : "preparing private archive";
  if (boundary === "removed") await purgeExport(core, storage, ticket.organizationId, ticket.exportId);
  else if (await buildExport(core, { storage, memory }, ticket)) {
    if (boundary === "published") return barrier(boundary);
  }
  return barrier("checkpoint not reached");
}

// The child never starts a listener or receives an executable command.
if (process.env.NODE_ENV !== "test" || !process.send) throw new Error("Test child only");
process.on("disconnect", () => process.exit(1));
process.once("message", (value) => {
  void exercise(value).catch(() => barrier(stage));
});
