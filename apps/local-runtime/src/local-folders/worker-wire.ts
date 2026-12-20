import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import {
  ApprovalResolvePayload,
  FOLDER_LIMITS,
  Id,
  PromptPayload,
  RuntimeCatalog,
  RuntimeId,
  SessionEvent,
  SessionSettingsPatch,
  SessionSkillsField,
  SessionStartPayload,
} from "@ocw/contracts";
import { z } from "zod";
import { FolderFault } from "./native.js";

export const WorkerSkills = z.strictObject({
  names: SessionSkillsField.shape.names,
  key: z.string().regex(/^[a-f0-9]{12}$/),
});
const limits = { ttl: z.int().positive().max(FOLDER_LIMITS.executionMs) };
const account = {
  lifetime: z
    .int()
    .positive()
    .max(24 * 60 * 60_000),
};
const Start = SessionStartPayload.pick({
  model: true,
  permissionMode: true,
  effort: true,
  contextWindow: true,
})
  .strict()
  .extend({ id: Id, model: z.string().min(1).max(200), skills: WorkerSkills.optional(), ...account });
const Prompt = PromptPayload.pick({ text: true, promptId: true, permissionMode: true, delivery: true })
  .strict()
  .extend({ text: z.string().max(512 * 1024) });
const WorkerOp = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("open"), runtime: RuntimeId }),
  z.strictObject({ op: z.literal("start"), options: Start }),
  z.strictObject({ op: z.literal("catalog"), ...account }),
  z.strictObject({ op: z.enum(["prompt", "steer"]), prompt: Prompt }),
  z.strictObject({ op: z.literal("configure"), settings: SessionSettingsPatch.strict() }),
  z.strictObject({ op: z.literal("approval"), answer: ApprovalResolvePayload.strict() }),
  z.strictObject({ op: z.literal("account"), ...account }),
  z.strictObject({ op: z.literal("skills"), skills: WorkerSkills.nullable() }),
  z.strictObject({ op: z.enum(["qualify", "interrupt", "renew", "stop"]) }),
]);
export type WorkerOp = z.infer<typeof WorkerOp>;
export const WorkerRequest = z.strictObject({ requestId: Id, ...limits, action: WorkerOp });
export const WorkerResponse = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("result"),
    requestId: Id,
    ok: z.boolean(),
    catalog: RuntimeCatalog.optional(),
    version: z.string().max(64).optional(),
  }),
  z.strictObject({ type: z.literal("event"), event: SessionEvent }),
]);
export type WorkerResponse = z.infer<typeof WorkerResponse>;
const maximum = 2 * 1024 * 1024;
export async function sendWorkerFrame(stream: Writable, message: unknown) {
  const line = Buffer.from(JSON.stringify(message) + "\n");
  if (line.length > maximum || stream.destroyed || !stream.writable) throw new FolderFault("invalid");
  if (!stream.write(line)) await once(stream, "drain", { signal: AbortSignal.timeout(5000) });
}
export async function* workerFrames(stream: Readable) {
  try {
    yield* parseWorkerFrames(stream);
  } catch (error) {
    // The decoder and JSON parser may include a portion of the input in
    // their error text. Preserve only a bounded, known transport code.
    if (error instanceof FolderFault && error.message === "limit") throw new FolderFault("limit");
    throw new FolderFault("invalid");
  }
}
async function* parseWorkerFrames(stream: Readable) {
  let fragments: Buffer[] = [];
  let length = 0;
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) throw new FolderFault("invalid");
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset);
      const fragment = chunk.subarray(offset, end === -1 ? undefined : end);
      length += fragment.length;
      if (length > maximum) throw new FolderFault("limit");
      fragments.push(fragment);
      if (end === -1) break;
      const frame = Buffer.concat(fragments);
      fragments = [];
      length = 0;
      yield JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(frame)) as unknown;
      offset = end + 1;
    }
  }
  if (length) throw new FolderFault("invalid");
}
