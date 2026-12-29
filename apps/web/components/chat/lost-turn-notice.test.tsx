import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { LostTurnNotice } from "./lost-turn-notice";

const html = (p: Partial<Parameters<typeof LostTurnNotice>[0]> = {}) =>
  renderToStaticMarkup(<LostTurnNotice waiting={false} pending={false} retry={() => undefined} {...p} />);

it("says what happened and offers the message again", () => {
  expect(html()).toContain("The connection was lost while the agent was working.");
  expect(html()).toContain("Try again");
  expect(html()).not.toContain('disabled=""');
});

it("waits for the answer under way, and for the press it is already sending", () => {
  expect(html({ waiting: true })).toContain("after the current answer");
  expect(html({ waiting: true })).toContain('disabled=""');
  expect(html({ pending: true })).toContain('disabled=""');
});
