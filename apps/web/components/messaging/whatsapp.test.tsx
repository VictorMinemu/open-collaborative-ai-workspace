import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { remoteAdvice } from "./disconnect";
import { account } from "./fixtures";
import { LocalCode, shouldCancelPair, usableFrame, WhatsAppPairing } from "./whatsapp";

it("requires an explicit warning and renders transient values only as a local canvas", () => {
  const html = render(<WhatsAppPairing account={{ ...account, retentionDays: 5 }} refresh={() => {}} />);
  expect(html).toContain("Baileys is an unofficial WhatsApp Web client");
  expect(html).toContain("Link number");
  expect(html).toContain("disabled=");
  expect(html).toContain("disabled:opacity-100");
  expect(html).toContain("disabled:bg-muted");
  expect(html).toContain("disabled:text-muted-foreground");
  const canvas = render(<LocalCode value="INERT_SYNTHETIC_TEST" />);
  expect(canvas).toContain("<canvas");
  expect(canvas).not.toMatch(/INERT_SYNTHETIC_TEST|<img|href=|http:|https:/);
});
it("refuses to paint a stale or expired frame and distinguishes remote revocation", () => {
  const frame = { frame: 3, expiresAt: new Date(500).toISOString(), value: "FAKE" };
  expect(usableFrame(frame, 2, 499)).toBe(true);
  expect(usableFrame(frame, 3, 499)).toBe(false);
  expect(usableFrame(frame, 2, 500)).toBe(false);
  expect(remoteAdvice("whatsapp", "unconfirmed")).toContain("Remove this linked device in WhatsApp");
  expect(remoteAdvice("whatsapp", "revoked")).not.toContain("Remove");
});

it("waits for the server to observe a retry before treating the previous disconnected state as final", () => {
  expect(shouldCancelPair({ ...account, status: "disconnected" }, account.revision, false)).toBe(false);
  expect(shouldCancelPair({ ...account, status: "attention" }, account.revision, false)).toBe(false);
  expect(shouldCancelPair({ ...account, status: "attention" }, account.revision, true)).toBe(true);
  expect(shouldCancelPair(account, account.revision + 1, false)).toBe(true);
});
