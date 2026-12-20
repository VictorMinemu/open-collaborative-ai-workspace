import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { MiniAppHandle, MiniAppScope } from "./mini-app-api";
import { miniAppLimits as limits, miniAppFits } from "./mini-app-limits";
import {
  MiniAppField,
  MiniAppKey,
  MiniAppLabel,
  MiniAppValues,
  matchesAppField,
  miniAppUnique,
} from "./mini-app-schema";
import { MiniAppPublicLink } from "./mini-app-sharing";

const fields = z
  .array(MiniAppField.refine((f) => f.default === undefined))
  .min(1)
  .max(limits.fields)
  .refine((values) => miniAppUnique(values.map((f) => f.id)));
const common = { title: MiniAppLabel, destination: MiniAppLabel, expiresAt: IsoDateTime };
const read = z
  .strictObject({
    ...common,
    mode: z.literal("read"),
    fields: fields.refine((list) => list.every((f) => !f.writable)),
    rows: z.array(MiniAppValues).min(1).max(limits.pageRows),
  })
  .refine(({ fields, rows }) =>
    rows.every(
      (row) =>
        Object.entries(row).every(([name, value]) => {
          const f = fields.find((f) => f.id === name);
          return !!f && matchesAppField(f, value);
        }) && fields.every((f) => !f.required || Object.hasOwn(row, f.id)),
    ),
  );
const submit = z.strictObject({
  ...common,
  mode: z.literal("submit"),
  fields: fields.refine((list) => list.every((f) => f.writable)),
});

/** The reviewed object is a projection, never a private manifest, authored tree or reference
 * that a public visitor could follow. The two public capabilities have disjoint wire shapes. */
export const MiniAppPublicProjection = z
  .unknown()
  .refine((v) => miniAppFits(v, limits.initBytes))
  .pipe(z.discriminatedUnion("mode", [read, submit]));
export type MiniAppPublicProjection = z.infer<typeof MiniAppPublicProjection>;
export const MiniAppPublicResponse = z.union([
  z.strictObject({ approvedAt: IsoDateTime, projection: read }),
  z.strictObject({ approvedAt: IsoDateTime, projection: submit, attempt: MiniAppHandle }),
  z.strictObject({ active: z.literal(true) }),
  z.strictObject({ submitted: z.literal(true) }),
]);
export type MiniAppPublicResponse = z.infer<typeof MiniAppPublicResponse>;
export const MiniAppPublicActivation = z.strictObject({ scope: MiniAppScope, previewId: Id });
export type MiniAppPublicActivation = z.infer<typeof MiniAppPublicActivation>;
export const MiniAppPublicControl = z.strictObject({
  scope: MiniAppScope,
  linkId: Id,
  revision: z.int().positive(),
});
export type MiniAppPublicControl = z.infer<typeof MiniAppPublicControl>;

// Only a manager can see these descriptors. They carry no record values, link or bearer.
const mode = z.enum(["read", "submit"]);
const collection = z.strictObject({
  id: Id,
  label: MiniAppLabel,
  alias: MiniAppKey,
  mode,
  fields: z
    .array(z.strictObject({ id: MiniAppKey, label: MiniAppLabel, required: z.boolean() }))
    .min(1)
    .max(limits.fields),
});
export const MiniAppPublicState = z
  .strictObject({
    enabled: z.boolean(),
    links: z.array(MiniAppPublicLink).max(limits.versions),
    approved: z
      .array(z.strictObject({ previewId: Id, expiresAt: IsoDateTime, mode, destination: MiniAppLabel }))
      .max(limits.versions),
    collections: z.array(collection).max(limits.collections),
  })
  .refine((v) => v.enabled || (!v.links.length && !v.collections.length && !v.approved.length));
export type MiniAppPublicState = z.infer<typeof MiniAppPublicState>;
