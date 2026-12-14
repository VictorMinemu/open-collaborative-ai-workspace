import type { FakeWeb } from "../../../../../infra/fake-model/fake-web.mjs";
import { loadEnv } from "../../config/env";

export { type FakeWeb, startFakeWeb } from "../../../../../infra/fake-model/fake-web.mjs";

export function webTestOrigins(fake: FakeWeb) {
  return {
    OCW_EGRESS_TEST_HOSTS: "127.0.0.1=127.0.0.1",
    OCW_WEB_TEST_HTTP_HOSTS: "127.0.0.1",
    OCW_WEB_TEST_ORIGINS: Object.entries(fake.origins)
      .map(([id, base]) => `${id}=${base}`)
      .join(","),
  };
}
export function webTestEnv(fake: FakeWeb) {
  return loadEnv({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
    ...webTestOrigins(fake),
  });
}
