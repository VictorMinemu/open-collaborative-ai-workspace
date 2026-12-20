import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { caddy, checkedProfile, issuerPlan, keycloak, realmFor } from "../infra/keys-issuer/profile.mjs";
import { checkIssuerStack, exactResource, withIssuerRun } from "./keys-issuer.mjs";

const id = "aeff0831467b";
const plan = issuerPlan(65, id);
test("a matching resource is the only allowed audience", () => {
  assert.equal(exactResource(plan, plan.resource), true);
  assert.equal(exactResource(plan, [plan.resource]), true);
  for (const wrong of [
    null,
    undefined,
    "",
    plan.site,
    `${plan.resource}/`,
    [plan.resource, plan.site],
    [plan.resource, plan.resource],
  ])
    assert.equal(exactResource(plan, wrong), false);
});
const compose = readFileSync("infra/keys-issuer/compose.yaml", "utf8");
test("only the three audited image digests on the owned loopback slots", () => {
  assert.equal(
    checkIssuerStack(plan, compose, () => false),
    true,
  );
  for (const change of [
    { ...plan, project: "ocw" },
    { ...plan, issuer: "https://example.com" },
    { ...plan, site: "https://workspace.ocw.test" },
    { ...plan, block: 9999 },
  ])
    assert.throws(() => checkIssuerStack(change, compose, () => false));
  for (const source of [
    compose.replace(keycloak, "quay.io/keycloak/keycloak:latest"),
    compose.replace(caddy, "caddy:2"),
    compose.replace("127.0.0.1", "0.0.0.0"),
  ])
    assert.throws(() => checkIssuerStack(plan, source, () => false));
  assert.throws(() => checkIssuerStack(plan, compose, () => true));
  for (const reserved of ["_default", "_protected", "-issuer-1", "-policy-1", "-proxy-1"]) {
    assert.throws(() => checkIssuerStack(plan, compose, (_, name) => name === plan.project + reserved));
  }
});
test("isolated public, confidential linking and introspection registrations", () => {
  const fixture = realmFor(plan);
  const realm = fixture.realm;
  const profile = checkedProfile(plan, fixture);
  const external = realm.clients.filter((c) => c.publicClient);
  assert.equal(external.length, 2);
  assert.deepEqual(
    profile.clients.map((c) => c.id),
    external.map((c) => c.clientId),
  );
  for (const client of realm.clients) {
    assert.equal(client.directAccessGrantsEnabled, false);
    assert.equal(client.implicitFlowEnabled, false);
    assert.equal(client.serviceAccountsEnabled, false);
    if (client.standardFlowEnabled) {
      assert.equal(client.attributes["pkce.code.challenge.method"], "S256");
      assert.equal(client.attributes["use.refresh.tokens"], "false");
      assert.equal(client.consentRequired, true);
      assert.deepEqual(client.redirectUris.length, 1);
      const audience = client.protocolMappers.find((m) => m.protocolMapper === "oidc-audience-mapper");
      assert.equal(audience.config["included.client.audience"], realm.clients[4].clientId);
      assert.equal(audience.config["introspection.token.claim"], "false");
      assert.ok(client.redirectUris[0].startsWith(`${plan.site}/`));
    }
  }
  const a = realm.clients.find((c) => c.clientId === profile.linking.id);
  const b = realm.clients.find((c) => c.clientId === profile.inspector.id);
  assert.ok(a.secret && b.secret && a.secret !== b.secret);
  assert.equal(JSON.stringify(profile).includes(a.secret), false);
  assert.equal(JSON.stringify(profile).includes(b.secret), false);
  assert.equal(b.clientId, plan.resource);
  b.clientId = plan.site;
  assert.throws(() => checkedProfile(plan, fixture));
});
test("cleanup runs for an owned partial start and never for a busy project", async () => {
  let runs = 0,
    releases = 0;
  const release = () => {
    releases++;
  };
  const run = () => {
    runs++;
    throw new Error("synthetic probe refused");
  };
  await assert.rejects(withIssuerRun(() => false, run, release));
  assert.equal(runs, 0);
  assert.equal(releases, 0);
  await assert.rejects(withIssuerRun(() => true, run, release));
  assert.equal(runs, 1);
  assert.equal(releases, 1);
});

test("a running installation binds its local route, allowed registrations and the two distinct API-only references", async () => {
  const { serverEnvironment } = await import("../infra/keys-issuer/profile.mjs");
  const fixture = realmFor(plan);
  const options = serverEnvironment(plan, fixture.realm);
  assert.equal(options.OCW_MCP_RESOURCE, plan.resource);
  assert.equal(options.OCW_MCP_ISSUER, plan.issuer);
  assert.equal(options.OCW_PUBLIC_WEB_URL, plan.site);
  assert.equal(options.OCW_PUBLIC_API_URL, plan.site);
  assert.ok(options.OCW_MCP_INTROSPECTION_SECRET !== options.OCW_MCP_LINK_SECRET);
  assert.equal(options.OCW_MCP_PROFILE.includes(options.OCW_MCP_LINK_SECRET), false);
  assert.equal(options.OCW_MCP_PROFILE.includes(options.OCW_MCP_INTROSPECTION_SECRET), false);
  assert.equal(JSON.stringify(options).includes(fixture.password), false);
  assert.throws(() => serverEnvironment({ ...plan, site: "https://unowned.example.test" }, fixture.realm));
  assert.throws(() => serverEnvironment(plan, realmFor(issuerPlan(65, "b23342221111")).realm));
});
test("the installation requires an explicit token resource at a private issuer ingress", async () => {
  const { policy } = await import("../infra/keys-issuer/profile.mjs");
  assert.match(policy, /^haproxy:3\.4\.9-alpine3\.25@sha256:[0-9a-f]{64}$/);
  const config = readFileSync("infra/keys-issuer/resource.cfg", "utf8");
  for (const item of [
    "req.body_param(resource),url_dec",
    "KEYS_RESOURCE",
    "http-request wait-for-body",
    "invalid_target",
    "grant_type",
    "authorization_code",
    "req.hdr(content-length) -m int 1:8192",
    "req.hdr(content-type) -m reg",
  ])
    assert.ok(config.includes(item));
  assert.doesNotMatch(config, /\b(?:log|capture|trace)\s/u);
  assert.match(compose, /networks: \[protected\]/);
  assert.match(compose, /internal: true/);
  assert.throws(() => checkIssuerStack(plan, compose.replace(policy, "haproxy:latest"), () => false));
});

test("the browser fixture never opens a client without the private lease and verified local origin", async () => {
  const { openPrivateClient } = await import("./keys-issuer.mjs");
  await assert.rejects(openPrivateClient({}), /Private issuer proof failed/);
});
