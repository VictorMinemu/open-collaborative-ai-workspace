import { randomBytes, randomUUID } from "node:crypto";
import { contactExample, inspectionExample, MiniAppInit, MiniAppPublicResponse } from "@ocw/contracts";
import { expect, it } from "vitest";
import { publicFrame, publicSubmission, readPublicHandle, visibilityGuard } from "./public-shell.mjs";
import { validInitialization } from "./viewer-runtime.mjs";

const handle = () => randomBytes(32).toString("base64url");
const correlation = randomUUID();
const approvedAt = new Date().toISOString();
const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
const common = { title: "Contact the team", destination: "Contact requests", expiresAt };
const form = MiniAppPublicResponse.parse({
  approvedAt,
  attempt: handle(),
  projection: { ...common, mode: "submit", fields: contactExample.manifest.collections[0]!.fields },
});
const f = inspectionExample.manifest.collections[0]!.fields.find((f) => f.id === "site")!;
const page = MiniAppPublicResponse.parse({
  approvedAt,
  projection: {
    ...common,
    mode: "read",
    fields: [{ ...f, writable: false }],
    rows: [{ site: "<script>example</script>" }],
  },
});

it("accepts only a complete opaque fragment, without parameters, encoding tricks or defaults", () => {
  const h = handle();
  expect(readPublicHandle("#" + h)).toBe(h);
  for (const bad of [h, "##" + h, "#" + h + "?q", "", "#" + h + "=", "#" + h.slice(1)])
    expect(readPublicHandle(bad)).toBeNull();
});

it("uses new public-only scope and row IDs and an inert fixed display tree, without any child handle or attempt", () => {
  for (const source of [page, form]) {
    const init = MiniAppInit.parse(publicFrame(source, correlation, "light"));
    expect(validInitialization(init, correlation, "public")).toBe(true);
    expect(validInitialization(init, correlation, "member")).toBe(false);
    expect(JSON.stringify(init)).not.toMatch(/attempt|handle|approvalId|userId|default|expiresAt/);
    expect(init.snapshot.collections).toHaveLength(1);
    if ("attempt" in source) {
      expect(JSON.stringify(init)).not.toContain(source.attempt);
      expect(init.mode).toBe("submit");
      expect(init.snapshot.pages).toEqual({});
      expect(init.snapshot.collections[0]?.operations).toEqual(["create"]);
    } else {
      expect(init.mode).toBe("copy");
      expect(
        init.snapshot.view.every(
          (n) => n.tag !== "button" && n.tag !== "input" && String(n.tag) !== "script",
        ),
      ).toBe(true);
      expect(init.snapshot.collections[0]?.operations).toEqual(["query"]);
      expect(init.snapshot.pages.public?.rows[0]?.values.site).toBe("<script>example</script>");
    }
  }
});

it("refuses extra fields, replays, alternate scopes, reads, subscriptions and all public copy operations", () => {
  const init = MiniAppInit.parse(publicFrame(form, correlation, "dark"));
  const header = { kind: "request", correlation, abi: 1, scope: init.snapshot.scope, seq: 1 };
  const call = { op: "ocw.db.create", alias: "public", values: { message: "Hello" } };
  expect(publicSubmission(init, { ...header, call }, 1)).toEqual(call.values);
  for (const variant of [
    { ...header, call, seq: 2 },
    { ...header, call, correlation: randomUUID() },
    { ...header, call, scope: { ...header.scope, generation: 2 } },
    { ...header, call: { ...call, alias: "other" } },
    { ...header, call: { ...call, values: { message: "Hello", owner: true } } },
    { ...header, call: { ...call, op: "ocw.db.get" } },
    { ...header, call: { ...call, op: "ocw.db.subscribe" } },
    { ...header, call, attempt: handle() },
    { ...header, call: { ...call, handle: handle() } },
  ])
    expect(publicSubmission(init, variant, 1)).toBeNull();
  expect(publicSubmission(init, { ...header, call }, 2)).toBeNull();
  const copy = MiniAppInit.parse(publicFrame(page, correlation, "light"));
  expect(publicSubmission(copy, { ...header, scope: copy.snapshot.scope, call }, 1)).toBeNull();
});

it("keeps a suspended copy masked across a late successful recheck and a failed current recheck", async () => {
  let hidden = true;
  let shown = 0,
    masked = 0,
    refused = 0;
  const resumed: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
  const change = visibilityGuard(
    () => hidden,
    () => {
      masked++;
    },
    () => {
      const pending = Promise.withResolvers<void>();
      resumed.push(pending);
      return pending.promise;
    },
    () => {
      shown++;
    },
    () => {
      refused++;
    },
  );
  await change();
  expect(masked).toBe(1);
  hidden = false;
  const prior = change();
  hidden = true;
  await change();
  hidden = false;
  const fresh = change();
  resumed[0]!.resolve();
  await prior;
  expect(shown).toBe(0);
  resumed[1]!.resolve();
  await fresh;
  expect(shown).toBe(1);
  hidden = true;
  await change();
  hidden = false;
  const failed = change();
  resumed[2]!.reject(new Error("unavailable"));
  await failed;
  expect(refused).toBe(1);
  expect(shown).toBe(1);
});
