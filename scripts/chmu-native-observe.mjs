import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { screenProof } from "./chmu-native-capture.mjs";
import { scenarioSteps } from "./chmu-native-run.mjs";

const digest = /^[a-f0-9]{64}$/u;
const nonce = /^[a-f0-9]{32}$/u;
function currentStep(binding, sequence) {
  const { revision, platform, scenario, build, run } = binding;
  assert.deepEqual(binding, { revision, platform, scenario, build, run });
  assert.match(revision, digest);
  assert.match(build, digest);
  assert.match(run, nonce);
  assert.ok(platform === "ios" || platform === "android");
  const steps = scenarioSteps(scenario);
  assert.ok(Number.isInteger(sequence) && sequence >= 0 && sequence <= steps.length);
  return sequence === 0 ? { name: "initial", screen: "ocw.signed-out" } : steps[sequence - 1];
}

// Give neither observer a prefilled success value. A file from an earlier step
// or another binary cannot count, even when the same installation is reused.
export function challenge(binding, sequence) {
  const step = currentStep(binding, sequence);
  return { ...binding, sequence, step: step.name, nonce: randomBytes(16).toString("hex") };
}
function expected(request) {
  const { sequence, step, nonce: token, ...binding } = request;
  assert.match(token, nonce);
  const live = currentStep(binding, sequence);
  assert.equal(step, live.name);
  return live;
}
export function initialObservation(request, ui) {
  const step = expected(request);
  assert.equal(request.sequence, 0);
  assert.deepEqual(ui, {
    ...request,
    observer: "native-accessibility",
    screen: step.screen,
    visible: 1,
    emptyFields: 2,
  });
  return ui.screen;
}
export function pairedObservation(request, ui, api) {
  const step = expected(request);
  assert.ok(request.sequence > 0);
  assert.deepEqual(ui, { ...request, observer: "native-accessibility", screen: step.screen, visible: 1 });
  assert.deepEqual(api, { ...request, observer: "local-api", state: step.api, checked: true });
  return { name: ui.step, screen: ui.screen, api: api.state, sequence: request.sequence };
}
const safeStates = new Map([
  ["startup/blank-login", "signed-out"],
  ["identity/login", "inbox"],
  ["identity/revoked", "revoked"],
  ["decisions/exact-effect", "approval-review"],
  ["decisions/duplicate", "stale"],
  ["notifications/denied", "permission-denied"],
  ["notifications/display", "generic-alert"],
]);
export function captureName(scenario, step) {
  const action = safeStates.get(scenario + "/" + step.name);
  if (action) assert.equal(step.screen, "ocw." + action);
  return action;
}
export function captureAction(request) {
  return captureName(request.scenario, expected(request));
}
export function checkReview(run, review) {
  const { platform, runtime, build, revision } = run;
  assert.ok(platform === "ios" || platform === "android");
  assert.match(revision, digest);
  assert.match(build, digest);
  assert.deepEqual(review, {
    platform,
    runtime,
    build,
    revision,
    reviewer: "operator",
    screenReader: platform === "ios" ? "VoiceOver" : "TalkBack",
    keyboard: true,
    scaling: true,
    dark: true,
    reducedMotion: true,
    safeAreas: true,
    permissionWording: true,
    traversal: true,
    lockScreen: true,
    switcher: true,
    redacted: true,
  });
}

export function measuredCapture(request, proof, image) {
  const action = captureAction(request);
  assert.ok(action);
  const { platform, build, revision } = request;
  const sha256 = createHash("sha256").update(image).digest("hex");
  assert.deepEqual(proof, { ...request, action, sha256 });
  screenProof(image, platform);
  return { platform, action, revision, build, sha256, file: "A/" + platform + "-" + action + ".png" };
}
