import {
  RESEARCH_REFUSAL_SENTENCES,
  WEB_RESEARCH_REFUSAL_SENTENCES,
  type WebOrderStep,
  type WebProviderHealth,
  type WebProviderId,
  type WebProviderView,
} from "@ocw/contracts";
import { timeText } from "./clock";

export function providerStateWord(state: WebProviderView["state"], until?: string, now = Date.now()): string {
  switch (state) {
    case "working":
      return "Working";
    case "failing":
      return "Failing often";
    case "resting": {
      if (!until) return "Resting";
      const end = new Date(until);
      const day =
        end.toDateString() === new Date(now).toDateString()
          ? ""
          : `${end.toLocaleDateString("en", { weekday: "short" })} `;
      return `Resting until ${day}${timeText(end, undefined, { hour: "2-digit", minute: "2-digit" })}`;
    }
    case "idle":
      return "No calls yet";
    case "off":
      return "Off";
    case "not_set_up":
      return "Not set up";
  }
}

export function healthText(health: WebProviderHealth): string {
  const { calls, answered, empty, blocked, errors } = health;
  if (!calls) return "No calls in the last 7 days.";
  return `7 days: ${answered.toLocaleString("en")} answered · ${empty.toLocaleString("en")} empty · ${blocked.toLocaleString("en")} blocked · ${errors.toLocaleString("en")} ${errors === 1 ? "error" : "errors"} · ${calls.toLocaleString("en")} ${calls === 1 ? "call" : "calls"}`;
}

export function chainSteps(steps: WebOrderStep[], off?: ReadonlySet<WebProviderId>): WebProviderId[][] {
  return steps.flatMap((step) => {
    const ids = step.providers.filter((id) => !off?.has(id));
    return step.parallel && ids.length ? [ids] : ids.map((id) => [id]);
  });
}

const refusals = { ...WEB_RESEARCH_REFUSAL_SENTENCES, ...RESEARCH_REFUSAL_SENTENCES };

export function refusalWord(code: keyof typeof refusals): string {
  return refusals[code];
}
