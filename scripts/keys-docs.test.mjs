import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { caddy, keycloak, policy } from "../infra/keys-issuer/profile.mjs";

const guide = "docs/keys-mcp-and-quorum.md";
const adr = "docs/adr/0071-keys-mcp-and-quorum.md";
const handoff = ".planning/phases/07.35-keys-mcp-and-quorum/07.35-INTEGRATION.md";
const read = (name) => readFileSync(name, "utf8");
const sections = [
  [
    "OCW_MCP_EXTERNAL=off",
    "OCW_MCP_EXTERNAL=on",
    "OCW_MCP_RESOURCE",
    "OCW_MCP_GENERATION",
    "OCW_MCP_PROFILE",
    "OCW_MCP_ISSUER",
    "OCW_MCP_LINK_SECRET_FILE",
    "OCW_MCP_INTROSPECTION_SECRET_FILE",
  ],
  [
    "/.well-known/oauth-protected-resource/api/v1/ocw-mcp",
    "/api/v1/me/external-mcp/callback",
    "resource indicator",
    "PKCE",
    "S256",
    "RS256",
    "introspection",
    "authorization request",
    "token exchange",
    "new consent",
    "Revoke access",
    "Disable access",
    "restart",
    "rollback",
    "Lost device",
  ],
  [
    "Keycloak 26.8.2",
    "HAProxy 3.4.9",
    keycloak.split("@")[1],
    policy.split("@")[1],
    caddy.split("@")[1],
    "1.30.1",
    "2025-11-25",
    "2.1.332",
    "0.172.0",
    "0.3.282",
    "Work Zone",
    "OpenCode",
  ],
  [
    "personal Bitwarden JSON",
    "2 MiB",
    "500",
    "100",
    "five minutes",
    "90 days",
    "manual",
    "OCW_SIGNIN_SERVICES=disabled",
    "local-fixture",
    "ocw-signin-fixture",
    "https://signin.ocw.test",
    "ocw-local-profile",
    "GreenMail",
    "test-only",
    "withdraw",
    "unsupported",
  ],
  [
    "Once",
    "This task",
    "One hour",
    "Until revoked",
    "quorum",
    "At least",
    "requester",
    "veto",
    "two minutes",
    "audit",
    "receipt",
    "unknown",
    "approvals",
    "denied",
  ],
  [
    "whoami",
    "search",
    "read",
    "post",
    "ask_agent",
    "tasks",
    "memory",
    "files",
    "512 UTF-8 bytes",
    "8 KiB per write",
    "16 KiB per content field",
    "32 KiB per request",
    "64 KiB per response",
    "four operations",
    "15 seconds",
    "identity:read",
    "chat:read",
    "tasks:stop",
    "memory:propose",
  ],
];
function checkGuide(doc) {
  for (const group of sections)
    for (const needle of group)
      assert.ok(doc.toLowerCase().includes(needle.toLowerCase()), `Missing operating instruction: ${needle}`);
  for (const pattern of [
    /^OCW_MCP_(?:LINK|INTROSPECTION)_SECRET=/m,
    /\bBearer\s+[A-Za-z0-9_./+-]{18,}/u,
    /\b(?:sk|ghp)[-_][A-Za-z0-9]+/u,
    /-----BEGIN .*PRIVATE KEY-----/u,
    /\bnode_tls_reject_unauthorized\b/iu,
  ])
    assert.doesNotMatch(doc, pattern);
}
test("the operator guide states the exact profile, limits, actor decisions and recovery paths", () => {
  const instructions = read(guide);
  checkGuide(instructions);
  for (const item of [
    "OCW_MCP_EXTERNAL=off",
    "resource indicator",
    "Keycloak 26.8.2",
    "unsupported",
    "512 UTF-8 bytes",
    "Lost device",
    "Revoke access",
  ]) {
    assert.throws(() =>
      checkGuide(instructions.replaceAll(new RegExp(item.replaceAll(".", "\\."), "gi"), "")),
    );
  }
});
test("the tested external MCP profile matches the release images in the operator and status guides", () => {
  const status = read("docs/STATUS.md").split("**07.35 ")[1]?.split("**07.36 ")[0] ?? "";
  for (const [name, image] of [
    ["Keycloak", keycloak],
    ["HAProxy", policy],
    ["Caddy", caddy],
  ]) {
    const version = /:(\d+\.\d+\.\d+)(?:-|@)/u.exec(image)?.[1];
    assert.ok(version);
    for (const doc of [read(guide), status]) assert.ok(doc.includes(`${name} ${version}`), name);
  }
  assert.ok(status.includes("](keys-mcp-and-quorum.md)"));
  assert.ok(read("docs/INSTALL.md").includes("](../infra/keys-issuer/resource.cfg)"));
});

test("ADR-0071, installation, PRD and the integration handoff point to the reviewed behavior", () => {
  const accepted = read(adr);
  for (const name of ["Status", "Date", "Context", "Decision", "Consequences"])
    assert.ok(accepted.includes(`## ${name}`));
  for (const file of [adr, "docs/INSTALL.md", "docs/prd/PRD.md"]) {
    const text = read(file);
    assert.ok(text.includes("keys-mcp-and-quorum.md"));
    for (const link of text.matchAll(/\]\(([^#)\s]*keys-mcp-and-quorum\.md)(?:#[^)]*)?\)/g)) {
      assert.ok(existsSync(resolve(dirname(file), link[1])));
    }
  }
  for (const item of ["ADR-0067", "ADR-0029", "actionHash", "requester", "07.38", "approval_votes"])
    assert.ok(accepted.includes(item));
  const notes = read(handoff);
  for (const item of [
    "AGENTS.md",
    "docs/STATUS.md",
    "STATE.md",
    "REQUIREMENTS.md",
    "ROADMAP.md",
    "pnpm verify",
    "07.38",
    "20261216073500_keys",
    "private-action",
    "keys-evidence",
  ])
    assert.ok(notes.includes(item));
});
