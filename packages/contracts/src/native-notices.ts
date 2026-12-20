import { z } from "zod";
import { Id, IsoDateTime } from "./common";

export const NativeDeployment = z.enum(["sandbox", "production"]);
export type NativeDeployment = z.infer<typeof NativeDeployment>;
export const NativePlatform = z.enum(["ios", "android"]);
export type NativePlatform = z.infer<typeof NativePlatform>;
export const nativeApplication = {
  sandbox: "dev.ocw.mobile.synthetic",
  production: "dev.ocw.mobile",
} as const;
/** The native HTTP bridge returns the status and raw JSON only. */
export const NativeHttpReply = z.strictObject({
  status: z
    .int()
    .min(200)
    .max(599)
    .refine((status) => status < 300 || status >= 400),
  body: z.string().max(4 * 1024 * 1024),
});

const device = {
  platform: NativePlatform,
  environment: NativeDeployment,
  appId: z.enum([nativeApplication.sandbox, nativeApplication.production]),
  token: z.string().min(32).max(4096),
};
const registration = {
  ...device,
  consent: z.strictObject({ version: z.literal(1), permission: z.literal("granted") }),
};
const authorizedDevice = (input: z.infer<z.ZodObject<typeof device>>) =>
  input.appId === nativeApplication[input.environment] &&
  (input.platform === "ios"
    ? /^[0-9a-fA-F]{64}$/u.test(input.token)
    : /^[a-zA-Z0-9._:-]+$/u.test(input.token));
export const NativeDeviceToken = z.strictObject(device).refine(authorizedDevice);
export type NativeDeviceToken = z.infer<typeof NativeDeviceToken>;
export const NativeRegistration = z.strictObject(registration).refine(authorizedDevice);
export type NativeRegistration = z.infer<typeof NativeRegistration>;

const digestInput = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const identity = {
  installationId: Id,
  generation: Id,
  revision: z.number().int().positive().max(2147483647),
};
const authenticated = { ...identity, proof: digestInput };
export const NativeStatusRequest = z.strictObject(authenticated);
export type NativeStatusRequest = z.infer<typeof NativeStatusRequest>;
export const NativeRotation = z.strictObject({ ...authenticated, ...registration }).refine(authorizedDevice);
export type NativeRotation = z.infer<typeof NativeRotation>;
/** One-way retirement can be submitted after losing the associated session. */
export const NativeRetirement = z.strictObject({ ...identity, retireProof: digestInput });
export type NativeRetirement = z.infer<typeof NativeRetirement>;
export const NativeBinding = z
  .strictObject({ ...authenticated, retireProof: digestInput, expiresAt: IsoDateTime })
  .refine((b) => b.proof !== b.retireProof);
export type NativeBinding = z.infer<typeof NativeBinding>;
export const NativeStatus = z.strictObject({ ...identity, active: z.literal(true), expiresAt: IsoDateTime });
export type NativeStatus = z.infer<typeof NativeStatus>;
export const NativeAvailability = z.strictObject({
  ios: NativeDeployment.nullable(),
  android: NativeDeployment.nullable(),
});
export type NativeAvailability = z.infer<typeof NativeAvailability>;
export const NativeRevoked = z.strictObject({ active: z.literal(false) });

/** The sandbox install UUID never leaves the device. Only the retire operation accepts a pending record. */
export const ProtectedInstallation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("active"), installation: Id, binding: NativeBinding }),
  z.strictObject({ kind: z.literal("retiring"), deadline: IsoDateTime, request: NativeRetirement }),
]);
export type ProtectedInstallation = z.infer<typeof ProtectedInstallation>;
