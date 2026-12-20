/** Public metadata for isolated tests. No provider credentials in this fixture. */
export function reviewedMcp(
  issuer = "https://issuer.ocw.test/realms/local",
  site = "https://workspace.ocw.test",
  generation = 1,
) {
  const endpoint = (segment: string) => `${issuer}/protocol/openid-connect/${segment}`;
  const profile = {
    discovery: `${issuer}/.well-known/openid-configuration`,
    authorization: endpoint("auth"),
    token: endpoint("token"),
    keys: endpoint("certs"),
    introspection: endpoint("token/introspect"),
    algorithm: "RS256",
    tokenClass: "at+jwt",
    subjectType: "public",
    grant: "authorization_code",
    clients: [{ id: "desktop-1", name: "Local editor", redirects: ["https://client.ocw.test/return"] }],
    origins: ["https://client.ocw.test"],
    linking: {
      id: "linker-1",
      secretRef: "OCW_MCP_LINK_SECRET",
      redirect: `${site}/api/v1/me/external-mcp/callback`,
    },
    inspector: { id: "inspector-1", secretRef: "OCW_MCP_INTROSPECTION_SECRET" },
  };
  const env = {
    OCW_MCP_EXTERNAL: "on" as const,
    OCW_MCP_RESOURCE: `${site}/api/v1/ocw-mcp`,
    OCW_MCP_GENERATION: String(generation),
    OCW_MCP_ISSUER: issuer,
    OCW_MCP_PROFILE: JSON.stringify(profile),
    OCW_PUBLIC_API_URL: site,
    OCW_PUBLIC_WEB_URL: site,
  };
  return { profile, env };
}
export const mcpTestBase = {
  NODE_ENV: "test",
  DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
  AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
  REDIS_URL: "redis://localhost:6379",
  BETTER_AUTH_SECRET: "b".repeat(32),
  OCW_SETUP_TOKEN: "s".repeat(18),
  OCW_ENCRYPTION_KEY: "a".repeat(64),
};
