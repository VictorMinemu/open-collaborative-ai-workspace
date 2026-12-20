import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { remoteAdvice } from "./disconnect";
import { account } from "./fixtures";
import { TelegramConnection, telegramHelp } from "./telegram";

it("keeps Telegram authorization write only, with same-identity rotation", () => {
  for (const verified of [false, true]) {
    const html = render(
      <TelegramConnection
        account={{ ...account, provider: "telegram", verifiedAt: verified ? "2026-01-01T00:00:00Z" : null }}
        refresh={() => {}}
      />,
    );
    expect(html).toContain('type="password"');
    expect(html.toLowerCase()).toContain('autocomplete="off"');
    expect(html).toContain(verified ? "Rotate token" : "Connect bot");
    expect(html).not.toMatch(/name="token"|value=".*:/);
  }
});
it("uses fixed recovery advice for every polling fault", () => {
  for (const reason of [
    "webhook",
    "poll_conflict",
    "rate_limit",
    "history_gap",
    "invalid_token",
    "different_account",
    "unavailable",
  ])
    expect(telegramHelp(reason)).toBeTruthy();
  expect(telegramHelp("UNTRUSTED")).not.toContain("UNTRUSTED");
  expect(remoteAdvice("telegram", "unconfirmed")).toContain("Revoke the token with BotFather");
});
it("separates webhook recovery instructions from the private token form", () => {
  const html = render(
    <TelegramConnection
      account={{ ...account, provider: "telegram", status: "attention", reason: "webhook" }}
      refresh={() => {}}
    />,
  );
  const view = /<div[^>]+role="status"[^>]*>([\s\S]+?)<\/div>/u.exec(html)?.[1] ?? "";
  expect(view).toContain("Bot connection paused");
  expect(view).toContain(telegramHelp("webhook"));
  expect(view).not.toContain("input");
});
