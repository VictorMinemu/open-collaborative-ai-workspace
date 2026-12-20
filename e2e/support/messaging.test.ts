import { describe, expect, it } from "vitest";
import { assertMessagingRun, evidenceName } from "./messaging-control";

const scoped = {
  NODE_ENV: "test",
  COMPOSE_PROJECT_NAME: "ocw-msg-66",
  OCW_E2E_STORAGE_PROJECT: "ocw-msg-66-storage",
  OCW_E2E_MESSAGING: "1",
  OCW_E2E_MESSAGING_KEY: "1".repeat(64),
  OCW_E2E_FAKE_URL: "http://127.0.0.1:6691",
  OCW_E2E_BASE_URL: "http://127.0.0.1:6689",
  OCW_E2E_API_URL: "http://127.0.0.1:6690",
  OCW_SETUP_TOKEN: "synthetic",
  OCW_E2E_ENV_FILE: "/tmp/ocw-msg-66.fake/run.env",
  OCW_MESSAGING_EVIDENCE_DIR: "/tmp/ocw-msg-66.fake/evidence",
  OCW_E2E_MESSAGING_RUN: "/tmp/ocw-e2e.synthetic",
};
describe("messaging fixture boundaries", () => {
  it("refuses public services, shared projects, unsafe captures and missing controls", () => {
    expect(() => assertMessagingRun(scoped)).not.toThrow();
    for (const patch of [
      { NODE_ENV: "production" },
      { OCW_E2E_MESSAGING_KEY: "" },
      { OCW_E2E_MESSAGING: "0" },
      { OCW_SETUP_TOKEN: "" },
      { OCW_E2E_STORAGE_PROJECT: "other" },
      { OCW_E2E_FAKE_URL: "http://127.0.0.1:9191" },
      { OCW_E2E_API_URL: "http://127.0.0.1:6691" },
      { OCW_E2E_API_URL: "https://example.invalid" },
      { OCW_MESSAGING_EVIDENCE_DIR: "/tmp/public" },
      { OCW_E2E_BASE_URL: "http://127.0.0.1:6689/path" },
    ])
      expect(() => assertMessagingRun({ ...scoped, ...patch })).toThrow("Isolated messaging");
  });
  it("names evidence only for the reviewed states", () => {
    expect(evidenceName("messaging-relink", "mobile", "dark")).toBe("messaging-relink-mobile-dark.png");
    expect(() => evidenceName("messaging-queue", "../../", "light")).toThrow();
  });
});
