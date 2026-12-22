import { expect, it, vi } from "vitest";
import { isQuestionShown, onQuestionShown, showQuestion } from "./open-questions";

it("a question counts while any place shows it, and whoever listens hears of each one", () => {
  const heard = vi.fn();
  const stop = onQuestionShown(heard);
  const banner = showQuestion("a");
  const page = showQuestion("a");
  expect(heard.mock.calls).toEqual([["a"], ["a"]]);
  expect([isQuestionShown("a"), isQuestionShown("b")]).toEqual([true, false]);
  banner();
  banner();
  expect(isQuestionShown("a")).toBe(true);
  page();
  expect(isQuestionShown("a")).toBe(false);
  stop();
  showQuestion("b")();
  expect(heard).toHaveBeenCalledTimes(2);
});
