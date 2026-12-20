import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { publicRepliesPath, resolveAgentRoute } from "@/components/agent/model";
import { profile } from "./fixtures";
import { ConsentReview } from "./owner-consent";

it("uses an owner destination independent of operations and offers only valid decisions", () => {
  expect(publicRepliesPath).toBe("/agent/public-replies");
  expect(resolveAgentRoute(["public-replies"])).toEqual({ kind: "public-replies" });
  for (const consent of ["pending", "approved", "declined", "withdrawn"] as const) {
    const markup = render(
      <ConsentReview
        item={{ ...profile, consent, account: "Support", provider: "telegram" }}
        refresh={() => {}}
      />,
    );
    expect(markup.includes("Approve public replies")).toBe(consent === "pending");
    expect(markup.includes("Withdraw approval")).toBe(consent === "approved");
    expect(markup).toContain("Only discuss entry tickets");
    expect(markup).not.toContain("Inbox");
  }
});
