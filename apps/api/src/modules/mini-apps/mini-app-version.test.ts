import { inspectionExample } from "@ocw/contracts";
import { expect, it } from "vitest";
import { compileMiniApp } from "./compile";
import { miniAppVersion } from "./mini-app-version";

it("freezes the exact original bytes, canonical tree, rights, scope, provenance and ABI", async () => {
  const { manifest, source } = inspectionExample;
  const first = await compileMiniApp(Buffer.from(source), manifest);
  if (!first.ok) throw new Error(first.code);
  const value = first.value;
  expect(value.digest).toMatch(/^[a-f0-9]{64}$/);
  expect(miniAppVersion(Buffer.from(source), manifest, value.view).digest).toBe(value.digest);
  expect(miniAppVersion(Buffer.from(source + " "), manifest, value.view).digest).not.toBe(value.digest);
  expect(miniAppVersion(Buffer.from(source), manifest, value.view.slice(0, 1)).digest).not.toBe(value.digest);
  expect(miniAppVersion(Buffer.from(source), { ...manifest, title: "Other" }, value.view).digest).not.toBe(
    value.digest,
  );
  expect(value.provenance).toBe("outside_content");
});
