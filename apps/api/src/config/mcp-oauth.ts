import { isIP } from "node:net";
import { isRefusedName } from "@ocw/egress-policy";
import { z } from "zod";

export const RESOURCE_PATH = "/api/v1/ocw-mcp";
export const MCP_CALLBACK = "/api/v1/me/external-mcp/callback";
export const MCP_METADATA = `/.well-known/oauth-protected-resource${RESOURCE_PATH}`;

type Settings = Partial<
  Record<
    | "OCW_MCP_EXTERNAL"
    | "OCW_MCP_RESOURCE"
    | "OCW_MCP_ISSUER"
    | "OCW_MCP_GENERATION"
    | "OCW_MCP_PROFILE"
    | "OCW_PUBLIC_WEB_URL"
    | "OCW_PUBLIC_API_URL",
    string | undefined
  >
>;
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/);
const unique = (a: readonly string[]) => new Set(a).size === a.length;
function https(value: string, origin = false) {
  const url = URL.parse(value);
  if (
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    isRefusedName(url.hostname) ||
    isIP(url.hostname) ||
    url.hostname.length > 253 ||
    !url.hostname.includes(".") ||
    url.hostname.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    return false;
  if (origin) return value === url.origin;
  // One spelling for every endpoint. In particular no escaped separators,
  // dot segments, fragments (including empty ones), credentials or patterns.
  return value === url.href && /^\/(?:[a-zA-Z0-9._~-]+(?:\/[a-zA-Z0-9._~-]+)*)?$/.test(url.pathname);
}
const endpoint = z
  .string()
  .max(1024)
  .refine((s) => https(s));
const Profile = z.strictObject({
  discovery: endpoint,
  authorization: endpoint,
  token: endpoint,
  keys: endpoint,
  introspection: endpoint,
  algorithm: z.literal("RS256"),
  tokenClass: z.enum(["at+jwt", "keycloak"]),
  subjectType: z.literal("public"),
  grant: z.literal("authorization_code"),
  clients: z
    .array(
      z.strictObject({
        id,
        name: z
          .string()
          .min(1)
          .max(80)
          .regex(/^[a-zA-Z0-9][a-zA-Z0-9 .()_-]*$/),
        redirects: z.array(endpoint).min(1).max(8).refine(unique),
      }),
    )
    .min(1)
    .max(32),
  origins: z
    .array(
      z
        .string()
        .max(512)
        .refine((s) => https(s, true)),
    )
    .min(1)
    .max(32)
    .refine(unique),
  linking: z.strictObject({ id, secretRef: z.literal("OCW_MCP_LINK_SECRET"), redirect: endpoint }),
  inspector: z.strictObject({
    id: z.union([id, endpoint]),
    secretRef: z.literal("OCW_MCP_INTROSPECTION_SECRET"),
  }),
});
type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T;
function freeze<T extends object>(o: T): Immutable<T> {
  for (const v of Object.values(o)) if (v && typeof v === "object") freeze(v);
  return Object.freeze(o) as Immutable<T>;
}
export type EnabledMcpPolicy = Immutable<{
  enabled: true;
  operatorGeneration: number;
  issuer: string;
  resource: string;
  profile: z.infer<typeof Profile>;
}>;
export type McpOAuthPolicy = EnabledMcpPolicy | Readonly<{ enabled: false; operatorGeneration: number }>;

// Keep validation errors opaque, even for a completely malformed profile.
// This parser has no network or secret-store access.
export function readMcpOAuthPolicy(settings: Settings): McpOAuthPolicy {
  const invalid = () => {
    throw new Error("Invalid external MCP configuration");
  };
  const raw = settings.OCW_MCP_GENERATION || "0";
  const operatorGeneration = Number(raw);
  if (!/^(?:0|[1-9][0-9]{0,9})$/.test(raw) || operatorGeneration > 2147483647) return invalid();
  if ((settings.OCW_MCP_EXTERNAL ?? "off") === "off")
    return Object.freeze({ enabled: false, operatorGeneration });
  const {
    OCW_MCP_ISSUER: issuer,
    OCW_MCP_RESOURCE: resource,
    OCW_MCP_PROFILE: metadata,
    OCW_PUBLIC_API_URL: api,
    OCW_PUBLIC_WEB_URL: web,
  } = settings;
  if (
    settings.OCW_MCP_EXTERNAL !== "on" ||
    !operatorGeneration ||
    !issuer ||
    issuer.length > 512 ||
    issuer.endsWith("/") ||
    !(https(issuer, true) || https(issuer)) ||
    !api ||
    !web ||
    !https(api, true) ||
    !https(web, true) ||
    !resource ||
    resource !== api + RESOURCE_PATH ||
    new URL(issuer).hostname === new URL(api).hostname ||
    new URL(issuer).hostname === new URL(web).hostname ||
    !metadata ||
    metadata.length > 32768
  )
    return invalid();
  let data: unknown;
  try {
    data = JSON.parse(metadata);
  } catch {
    return invalid();
  }
  const parsed = Profile.safeParse(data);
  if (!parsed.success) return invalid();
  const profile = parsed.data;
  const destinations = [
    profile.discovery,
    profile.authorization,
    profile.token,
    profile.keys,
    profile.introspection,
  ];
  if (
    destinations.some((url) => !url.startsWith(`${issuer}/`)) ||
    !unique(destinations) ||
    profile.discovery !== `${issuer}/.well-known/openid-configuration` ||
    profile.linking.redirect !== api + MCP_CALLBACK ||
    (!id.safeParse(profile.inspector.id).success &&
      !(profile.tokenClass === "keycloak" && profile.inspector.id === resource)) ||
    !unique([profile.linking.id, profile.inspector.id, ...profile.clients.map((client) => client.id)]) ||
    !unique([profile.linking.redirect, ...profile.clients.flatMap((client) => client.redirects)]) ||
    profile.clients.some((client) =>
      client.redirects.some((url) => !profile.origins.includes(new URL(url).origin)),
    )
  )
    return invalid();
  return freeze({ enabled: true as const, operatorGeneration, issuer, resource, profile });
}
