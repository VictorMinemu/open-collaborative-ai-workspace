import assert from "node:assert/strict";
import test from "node:test";
import { imageCheckArgs, imageIdentity, runtimeMatches } from "./production-image.mjs";

test("validates the production image before allowing any peer overlay", async () => {
  const id = await imageIdentity();
  assert.match(id, /^[a-f0-9]{64}$/);
  const ok = {
    User: "10003:10003",
    WorkingDir: "/app",
    Entrypoint: ["node", "/app/worker.mjs"],
    Env: ["NODE_ENV=production", "PATH=/usr/bin"],
    Labels: { "ocw.messaging.review": id },
  };
  assert.ok(runtimeMatches(ok, id));
  for (const change of [
    { User: "0" },
    { WorkingDir: "/" },
    { Entrypoint: ["node", "/app/fixture.mjs"] },
    { Env: ["NODE_ENV=test"] },
    { Env: [...ok.Env, "EXTRA=untrusted"] },
    { Volumes: { "/tmp": {} } },
    { ExposedPorts: { "80/tcp": {} } },
    { Labels: {} },
  ]) {
    assert.equal(runtimeMatches({ ...ok, ...change }, id), false);
  }
  assert.equal(runtimeMatches(ok, "b".repeat(64)), false);
  const args = imageCheckArgs(id);
  for (const flag of [
    "--pull=never",
    "--network=none",
    "--log-driver=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--rm",
    "-i",
  ])
    assert.ok(args.includes(flag), flag);
  assert.equal(args.at(-1), "ocw-messaging-whatsapp:review-" + id);
  assert.ok(!args.some((x) => /--env|--volume|--entrypoint|--privileged|--mount/.test(x)));
});
