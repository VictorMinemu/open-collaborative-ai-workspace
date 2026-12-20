import { expect, it } from "vitest";
import { loadEnv } from "./env";

const base = {
  DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
  AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
  REDIS_URL: "redis://localhost:6379",
  BETTER_AUTH_SECRET: "b".repeat(32),
  OCW_SETUP_TOKEN: "s".repeat(16),
  OCW_ENCRYPTION_KEY: "a".repeat(64),
  OCW_PUBLIC_WEB_URL: "https://app.company.example",
  OCW_PUBLIC_API_URL: "https://api.company.example",
  OCW_TRUSTED_ORIGINS: "https://trusted.company.example",
  OCW_FILE_PREVIEW_ORIGIN: "https://preview.example",
  OCW_APP_PUBLIC_ORIGIN: "https://apps-public.example",
  OCW_APP_VIEWER_ORIGIN: "https://apps-viewer.example",
  OCW_S3_PUBLIC_URL: "https://storage.company.example",
};
const parse = (value?: string, mode = "production") =>
  loadEnv({ ...base, NODE_ENV: mode, OCW_PUBLIC_FILE_ORIGIN: value }).OCW_PUBLIC_FILE_ORIGIN;
it("keeps the public site disabled until the dedicated origin is canonical and independent", () => {
  expect(parse()).toBeNull();
  expect(parse("")).toBeNull();
  expect(parse("https://downloads.example.net")).toBe("https://downloads.example.net");
  for (const value of [
    "https://public.example.net/a",
    "https://public.example.net?",
    "https://public.example.net#",
    "https://*.example.net",
    "http://public.example.net",
    "https://@public.example.net",
    "https://name:pass@public.example.net",
    "https://public.example.net.",
    "https://public.example.net:443",
    "https://PUBLIC.example.net",
    "https://public%2eexample.net",
    "https://0x7f000001",
    "https://localhost",
    "https://127.0.0.1",
    "http://files-public.localhost:6890",
    "https://api.company.example:8443",
    "https://nested.app.company.example",
    base.OCW_FILE_PREVIEW_ORIGIN,
    base.OCW_APP_PUBLIC_ORIGIN,
    base.OCW_APP_VIEWER_ORIGIN,
    base.OCW_PUBLIC_WEB_URL,
    base.OCW_S3_PUBLIC_URL,
    base.OCW_PUBLIC_API_URL,
    base.OCW_TRUSTED_ORIGINS,
  ])
    expect(() => parse(value), value).toThrow(/OCW_PUBLIC_FILE_ORIGIN/);
});
it("permits an explicit loopback origin only outside production", () => {
  const local = "http://files-public.localhost:6890";
  expect(parse(local, "test")).toBe(local);
  expect(parse(local, "development")).toBe(local);
  expect(() => parse("http://files-public.localhost.example:6890", "test")).toThrow(/OCW_PUBLIC_FILE_ORIGIN/);
  expect(() => parse("http://files-public.localhost:6890/path", "test")).toThrow(/OCW_PUBLIC_FILE_ORIGIN/);
});
