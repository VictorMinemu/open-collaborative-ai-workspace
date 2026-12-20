import { spawnSync } from "node:child_process";
import { expect } from "@playwright/test";
import {
  classifySetup,
  GUEST_OUTPUT_LIMIT,
  guestResult,
  headlessOutput,
  recordHeadlessEvidence,
  unpairedGuest,
} from "../support/headless-profile";
import { test } from "../support/keys-test";
import { API_URL } from "../tests/env";

const HOME_IN = "/home/node";
const RUNTIME = `${HOME_IN}/.local/bin/ocw-runtime`;
const NO_MANAGER =
  "ocw-runtime service: systemd is not running here: run `ocw-runtime run` under your own supervisor (Docker restart policy, tmux, supervisord)\n";

// Wait for both streams to close. A timeout, signal or buffer overflow cannot
// turn a truncated diagnostic into an accepted refusal. Never report the bytes.
function inContainer(args: string[]) {
  headlessOutput(process.env);
  const child = spawnSync(
    "docker",
    [
      "exec",
      "-u",
      "node",
      "-e",
      `HOME=${HOME_IN}`,
      "-w",
      HOME_IN,
      process.env.PROOF_CONTAINER ?? "",
      ...args,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30000,
      killSignal: "SIGKILL",
      maxBuffer: GUEST_OUTPUT_LIMIT,
    },
  );
  return guestResult(child);
}

function checkUnpaired() {
  const files = inContainer([
    "node",
    "-e",
    `const fs = require("node:fs");
    for (const name of ["device-token", "runtime.json", "projects.json"])
      if (fs.lstatSync(process.env.HOME + "/.ocw/" + name, { throwIfNoEntry: false })) process.exit(1);`,
  ]);
  const calls = inContainer([
    "curl",
    "-fsS",
    "--max-time",
    "5",
    "--write-out",
    "%{http_code}",
    `${API_URL}/_ocw-proof-count`,
  ]);
  expect(unpairedGuest(files, calls)).toBe(true);
}

test("The installed non-systemd guest refuses setup before any pairing request", async () => {
  if (test.info().project.name !== "headless") throw Error("Use the private proof runner");
  test.setTimeout(180000);
  const service = inContainer([RUNTIME, "service", "install"]);
  expect(service.code === 1 && service.output === NO_MANAGER && !service.diagnostic).toBe(true);
  checkUnpaired();
  const setup = inContainer([
    RUNTIME,
    "setup",
    "--server",
    API_URL,
    "--yes",
    "--name",
    "proof-server",
    "--project",
    `${HOME_IN}/work/repo`,
    "--service",
    "none",
  ]);
  expect(classifySetup(setup.code, setup.diagnostic, setup.output) === "provider-unavailable").toBe(true);
  checkUnpaired();
  recordHeadlessEvidence(process.env, "provider-unavailable");
});
