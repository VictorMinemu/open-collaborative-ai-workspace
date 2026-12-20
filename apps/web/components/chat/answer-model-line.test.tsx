import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { AnswerModelLine } from "./answer-model-line";

it("explains Automatic and fallback choices without decorating an ordinary fixed answer", () => {
  const model = { label: "M", auto: false, fallback: false };
  expect(render(<AnswerModelLine model={model} />)).toBe("");
  expect(render(<AnswerModelLine model={{ ...model, auto: true }} />)).toContain("Automatic · M");
  expect(render(<AnswerModelLine model={{ ...model, fallback: true, defaultLabel: "A" }} />)).toContain(
    "Model no longer allowed · using A",
  );
});
