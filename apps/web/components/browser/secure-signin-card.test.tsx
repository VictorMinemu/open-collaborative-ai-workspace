import { randomUUID } from "node:crypto";
import type { PrivateSignInOptions } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { serviceChoices } from "@/lib/secure-signin";
import { PrivateServiceChoices, PrivateStep } from "./secure-signin-card";

const origin = "https://signin.ocw.test",
  agentId = randomUUID();
const pick = {
  id: randomUUID(),
  alias: "Local reports",
  access: "recipient" as const,
  revision: 1,
  expiresAt: new Date(Date.now() + 300000).toISOString(),
  factorEnabled: false,
};
const options: PrivateSignInOptions = {
  status: "available",
  origin,
  serviceId: "ocw-signin-fixture",
  serviceRevision: 1,
  agentId,
  profiles: [pick],
};
it("shows eligible aliases only in the live private tab and keeps a manual recovery choice", () => {
  expect(serviceChoices(options, agentId, "other.test")).toBeNull();
  expect(serviceChoices(options, randomUUID(), "signin.ocw.test")).toBeNull();
  expect(serviceChoices({ status: "manual" }, agentId, "signin.ocw.test")).toBeNull();
  const html = renderToStaticMarkup(
    <PrivateServiceChoices service={options} busy={false} onChoose={() => {}} onManual={() => {}} />,
  );
  expect(html).toContain("Local reports");
  expect(html).toContain(origin);
  expect(html).toContain("Shared with you");
  expect(html).toContain("Take control manually");
  expect(html).not.toContain(pick.id);
  expect(html).not.toMatch(/<input\b|<img\b|<code>|href=/);
});
it("requires separate gestures for the sign-in, factor, mailbox and return, with no copy or ordinary frame", () => {
  const show = (stage: "private" | "factor" | "mail" | "waiting_mail" | "ready", busy = false) =>
    renderToStaticMarkup(
      <PrivateStep
        stage={stage}
        busy={busy}
        mailboxes={[{ id: randomUUID(), alias: "Orders inbox", binding: "1".repeat(64) }]}
        onAction={() => {}}
      />,
    );
  expect(show("private")).toContain("Continue with this sign-in");
  expect(show("private", true)).toContain("disabled");
  expect(show("factor")).toContain("Confirm the second factor");
  expect(show("factor")).toContain('type="password"');
  expect(show("mail")).toContain("Approve this email check");
  expect(show("mail")).toContain("Orders inbox");
  expect(show("waiting_mail")).toContain("Check delivery");
  expect(show("ready")).toContain("Return control");
  for (const step of ["private", "factor", "mail", "waiting_mail", "ready"] as const)
    expect(show(step)).not.toMatch(/<img|<canvas|copy|href=|1{64}/i);
});
