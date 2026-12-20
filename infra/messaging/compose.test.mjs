import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const required = Object.fromEntries(
  [
    "POSTGRES_PASSWORD",
    "OCW_DB_APP_PASSWORD",
    "OCW_DB_AUTH_PASSWORD",
    "OCW_DB_MIGRATOR_PASSWORD",
    "BETTER_AUTH_SECRET",
    "OCW_SETUP_TOKEN",
    "OCW_ENCRYPTION_KEY",
    "OCW_CELL_TOKEN",
  ].map((k) => [k, "x".repeat(40)]),
);
function render(profiles) {
  const r = spawnSync(
    "docker",
    [
      "compose",
      "--env-file",
      "/dev/null",
      "-p",
      "ocw-msg-66-config",
      "-f",
      "compose.yaml",
      ...profiles.flatMap((p) => ["--profile", p]),
      "config",
      "--format",
      "json",
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...required,
        ...(profiles.includes("messaging")
          ? { OCW_MESSAGING_TOKEN: "m".repeat(40), OCW_MESSAGING_URL: "http://sandboxd:8090" }
          : {}),
      },
      encoding: "utf8",
    },
  );
  assert.equal(r.status, 0);
  return JSON.parse(r.stdout).services;
}
test("messaging is disabled by default and separate from the sandbox switch", () => {
  for (const profiles of [[], ["sandbox"]]) {
    const services = render(profiles);
    assert.equal(services["messaging-whatsapp-image"], undefined);
    assert.equal(services.api.environment.OCW_MESSAGING_URL, "");
    assert.equal(services.api.environment.OCW_MESSAGING_TELEGRAM, "off");
  }
});
test("only sandboxd shares its private network with the API and owns the Docker socket", () => {
  for (const profiles of [["messaging"], ["messaging", "sandbox"]]) {
    const services = render(profiles),
      worker = services["messaging-whatsapp-image"];
    assert.equal(worker?.scale, 0);
    assert.equal(worker.network_mode, "none");
    assert.equal(worker.environment, undefined);
    assert.equal(worker.ports, undefined);
    assert.equal(services.sandboxd.environment.OCW_MESSAGING_IMAGE, worker.image);
    assert.equal(
      services.sandboxd.environment.OCW_MESSAGING_TOKEN === services.api.environment.OCW_MESSAGING_TOKEN,
      true,
    );
    assert.ok(services["sandbox-egress-image"]);
    assert.equal(services.sandboxd.ports, undefined);
    assert.equal(services.openclaw.environment.OCW_MESSAGING_TOKEN, undefined);
    assert.equal(services.api.environment.OCW_MESSAGING_TEST_URL, undefined);
    assert.equal(services.api.environment.NODE_ENV, "production");
    if (!profiles.includes("sandbox")) {
      assert.equal(services.api.environment.OCW_SANDBOX_URL, "");
      assert.equal(services["sandbox-brw-image"], undefined);
    }
    assert.deepEqual(
      Object.keys(services).filter((k) =>
        services[k].volumes?.some((m) => m.target?.includes("docker.sock")),
      ),
      ["sandboxd"],
    );
    assert.deepEqual(
      Object.keys(services)
        .filter((k) => services[k].networks?.["sandbox-control"] !== undefined)
        .sort(),
      ["api", "sandboxd"],
    );
  }
});
