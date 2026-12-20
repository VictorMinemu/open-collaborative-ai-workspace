import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { browserNetworkSpec, egressNetworkSpec, networkSpec } from "../../apps/sandboxd/src/spec";
import { decideAddress } from "../../packages/egress-policy/src/index";
import { privateNetworkArgs } from "./keys-networks";
import { fakeSiteHosts } from "./sandbox";

const ns = "ocw-keys-65-000000000000";
const orgId = "d7e20d53-054a-4135-a706-a3fe3b7f1458";
const desktop = { project: "desktop", orgId, agentId: "d7e20d53-054a-4135-a706-a3fe3b7f1459" };
const mobile = { project: "mobile", orgId, agentId: "d7e20d53-054a-4135-a706-a3fe3b7f145a" };

it("reserves disjoint private sandbox networks with the broker's exact labels and separation", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocw-keys-"));
  const env = {
    OCW_KEYS_BLOCK: "65",
    OCW_KEYS_PRIVATE: "1",
    OCW_KEYS_SANDBOX: "1",
    OCW_KEYS_RUN_ID: "000000000000",
    OCW_KEYS_RUN_DIR: dir,
    OCW_E2E_ENV_FILE: join(dir, ".env"),
    OCW_E2E_SANDBOX_NS: ns,
    COMPOSE_PROJECT_NAME: "ocw-keys-65",
  };
  try {
    expect(() => privateNetworkArgs(env)).toThrow();
    writeFileSync(join(dir, "claimed"), env.OCW_KEYS_RUN_ID, { mode: 0o600 });
    const commands = [undefined, desktop, mobile].flatMap((actor) => privateNetworkArgs(env, actor));
    expect(commands.map((cmd) => cmd[cmd.indexOf("--subnet") + 1])).toEqual(
      [96, 112, 128, 144, 160, 176].map((offset) => `10.250.65.${offset}/28`),
    );
    expect(commands.map((cmd) => cmd.includes("--internal"))).toEqual([true, false, true, true, true, true]);
    expect(commands[0]?.at(-1)).toBe(`${ns}-sites`);
    expect(commands[1]).toContain("com.docker.network.bridge.enable_icc=false");
    const specs = [
      egressNetworkSpec(ns),
      ...[desktop, mobile].flatMap((actor) => [
        networkSpec({ ns, ...actor }),
        browserNetworkSpec({ ns, ...actor }),
      ]),
    ];
    for (const [index, spec] of specs.entries()) {
      const cmd = commands[index + 1];
      expect(cmd?.at(-1)).toBe(spec.Name);
      for (const [name, value] of Object.entries(spec.Labels)) expect(cmd).toContain(`${name}=${value}`);
    }
    for (const edit of [
      { OCW_KEYS_PRIVATE: "0" },
      { OCW_KEYS_SANDBOX: "0" },
      { OCW_E2E_SANDBOX_NS: "ocw-e2e" },
      { OCW_KEYS_BLOCK: "6200" },
      { OCW_KEYS_RUN_ID: "111111111111" },
      { COMPOSE_PROJECT_NAME: "another" },
      { NODE_ENV: "production" },
      { OCW_E2E_ENV_FILE: join(dir, "another") },
    ]) {
      expect(() => privateNetworkArgs({ ...env, ...edit })).toThrow();
    }
    expect(() => privateNetworkArgs(env, { ...mobile, agentId: "-x" })).toThrow();
    expect(() => privateNetworkArgs(env, { ...mobile, project: "other" })).toThrow();
    writeFileSync(join(dir, "released"), "1");
    expect(() => privateNetworkArgs(env)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("admits the private service only at its registered HTTPS port in an isolated sign-in run", () => {
  const decision = (env: NodeJS.ProcessEnv, port = 443) =>
    decideAddress({
      mode: "public",
      privateHosts: fakeSiteHosts(env),
      allowHosts: [],
      host: "signin.ocw.test",
      address: "10.250.65.98",
      port,
    }).allowed;
  const env = { OCW_KEYS_PRIVATE: "1", OCW_KEYS_SIGNIN: "1" };
  expect(decision(env)).toBe(true);
  expect(decision(env, 80)).toBe(false);
  expect(decision(env, 8443)).toBe(false);
  expect(decision({ OCW_KEYS_SIGNIN: "1" })).toBe(false);
  expect(decision({ OCW_KEYS_PRIVATE: "1" })).toBe(false);
});
