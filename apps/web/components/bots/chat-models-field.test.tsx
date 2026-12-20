import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { BotForm } from "./bot-form";
import { ChatModelsField, chatModelChange } from "./chat-models-field";

const models = Array.from({ length: 22 }, (_, i) => ({
  provider: "mock" as const,
  modelId: `m${i}`,
  label: `Model ${i}`,
  isDefault: i === 0,
}));
const props = { models, name: "Nova", defaultRef: "mock/m0", value: ["mock/old"], onChange: () => {} };
it("keeps the default, allows removing a stale choice and caps the full set at twenty", () => {
  const form = render(<ChatModelsField {...props} />);
  for (const part of [
    "Models people may pick",
    "Always available",
    "mock/old",
    "No longer allowed by your admin.",
  ])
    expect(form).toContain(part);
  const full = render(
    <ChatModelsField {...props} value={models.slice(1, 20).map((m) => `mock/${m.modelId}`)} />,
  );
  expect(full).toContain("20 of 20");
  expect(full.match(/disabled=""/gu)).toHaveLength(3);
  expect(render(<ChatModelsField {...props} value={[]} readOnly />)).toContain(
    "People can pick only Model 0.",
  );
  expect(chatModelChange(["mock/m1"], ["mock/m1"])).toEqual({});
  expect(chatModelChange([], ["mock/m1"])).toEqual({ chatModels: [] });
});
it("shows an unavailable saved choice beside the default before a long scrollable catalog", () => {
  const html = render(<ChatModelsField {...props} value={["mock/m20", "mock/old"]} />);
  const order = Array.from(html.matchAll(/data-model="([^"]+)"/gu), (match) => match[1]);
  expect(order.slice(0, 3)).toEqual(["mock/m0", "mock/old", "mock/m1"]);
  expect(new Set(order).size).toBe(order.length);
});
it("the bot form shows the field only for team configuration", () => {
  const values = {
    name: "Nova",
    username: "nova",
    description: "",
    avatar: "",
    model: "mock::m0",
    instructions: "",
  };
  const form = {
    models,
    values,
    errors: {},
    idPrefix: "nova",
    onChange: () => {},
    usernameTouched: false,
    onUsernameTouched: () => {},
  };
  expect(render(<BotForm {...form} />)).not.toContain("bot-chat-models");
  expect(render(<BotForm {...form} values={{ ...values, chatModels: [] }} />)).toContain("bot-chat-models");
});
