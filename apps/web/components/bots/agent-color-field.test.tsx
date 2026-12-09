import { AGENT_COLOR_LABELS, AGENT_COLORS, type Agent, type AgentColor } from "@ocw/contracts";
import type { KeyboardEvent, ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRadioGroupKeyDown } from "../work-zone/new-session-sections";
import { AgentColorField } from "./agent-color-field";
import { BotForm, type BotFormValues, colorChange, formColor } from "./bot-form";

/**
 * The Colour field of a personal agent's settings (07.23 D-08, UI-SPEC § 3.4): 8 swatches in a radiogroup named
 * "Colour", the current one checked with a ring and a Check, arrow keys move and select, saved through the sheet's
 * existing save path. Team bots have no Colour field.
 */

const NOVA = "01a11635-d6e7-7c87-9f17-0000000000a2";

function radiosOf(html: string): string[] {
  return html.match(/<button[^>]*role="radio"[^>]*>/g) ?? [];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AgentColorField", () => {
  it("is a radiogroup named Colour with the 8 colours named by label, the current one checked", () => {
    const html = renderToStaticMarkup(<AgentColorField value="rose" onChange={() => undefined} />);
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Colour"');
    expect(html).toContain('data-testid="agent-color"');
    expect(html).toContain(">Colour<");
    const radios = radiosOf(html);
    expect(radios).toHaveLength(8);
    AGENT_COLORS.forEach((key, i) => {
      const radio = radios[i] ?? "";
      expect(radio).toContain(`data-color="${key}"`);
      expect(radio).toContain(`aria-label="${AGENT_COLOR_LABELS[key]}"`);
      expect(radio).toContain(`background-color:var(--agent-${key})`);
      expect(radio).toContain("size-8");
      expect(radio).toContain("max-lg:size-11");
      expect(radio).toContain("rounded-full");
      // One tab stop: the checked swatch.
      expect(radio).toContain(key === "rose" ? 'aria-checked="true"' : 'aria-checked="false"');
      expect(radio).toContain(key === "rose" ? 'tabindex="0"' : 'tabindex="-1"');
    });
  });

  it("marks the checked swatch with the ring and a Check (white on light, the background on dark)", () => {
    const html = renderToStaticMarkup(<AgentColorField value="rose" onChange={() => undefined} />);
    const checked = radiosOf(html).find((r) => r.includes('data-color="rose"')) ?? "";
    expect(checked).toContain("ring-2");
    expect(checked).toContain("ring-ring");
    expect(checked).toContain("ring-offset-2");
    expect(checked).toContain("ring-offset-background");
    const unchecked = radiosOf(html).find((r) => r.includes('data-color="sky"')) ?? "";
    expect(unchecked).not.toContain("ring-ring");
    const checks = html.match(/<svg[^>]*lucide-check[^>]*>/g) ?? [];
    expect(checks).toHaveLength(1);
    expect(checks[0]).toContain("text-white");
    expect(checks[0]).toContain("dark:text-background");
  });

  it("arrow keys move to the next colour and select it", () => {
    const element = AgentColorField({ value: "rose", onChange: () => undefined }) as ReactElement<{
      children: ReactElement<{ role: string; onKeyDown: unknown }>[];
    }>;
    const group = element.props.children.find((c) => c?.props?.role === "radiogroup");
    expect(group?.props.onKeyDown).toBe(onRadioGroupKeyDown);

    // The handler on a fake group: focus on Rose, ArrowRight → Amber focused and clicked.
    const picked: AgentColor[] = [];
    const radios = AGENT_COLORS.map((key) => ({ key, focus: vi.fn(), click: () => picked.push(key) }));
    vi.stubGlobal("document", { activeElement: radios[3] });
    const event = {
      key: "ArrowRight",
      preventDefault: vi.fn(),
      currentTarget: { querySelectorAll: () => radios },
    } as unknown as KeyboardEvent<HTMLElement>;
    onRadioGroupKeyDown(event);
    expect(radios[4]?.focus).toHaveBeenCalled();
    expect(picked).toEqual(["amber"]);
  });
});

describe("the bot form", () => {
  const values: BotFormValues = {
    name: "Nova",
    username: "nova",
    avatar: "🤖",
    description: "",
    instructions: "Be helpful.",
    model: "openai::gpt-5",
  };
  const form = (v: BotFormValues) =>
    renderToStaticMarkup(
      <BotForm
        values={v}
        errors={{}}
        onChange={() => undefined}
        models={[]}
        idPrefix="bot"
        usernameTouched
        onUsernameTouched={() => undefined}
      />,
    );

  it("a personal agent's settings show the Colour field under the Avatar row", () => {
    const html = form({ ...values, color: "emerald" });
    expect(html).toContain('data-testid="agent-color"');
    expect(html.indexOf('aria-label="Avatar"')).toBeLessThan(html.indexOf('aria-label="Colour"'));
    expect(html.indexOf('aria-label="Colour"')).toBeLessThan(html.indexOf('data-testid="bot-name"'));
    expect(radiosOf(html).find((r) => r.includes('data-color="emerald"'))).toContain('aria-checked="true"');
  });

  it("a team bot's settings have no Colour field", () => {
    expect(form(values)).not.toContain('data-testid="agent-color"');
  });

  it("a personal agent's colour is the stored one, else the derived one; a team bot has none", () => {
    const personal = { id: NOVA, scope: "personal", color: "sky" } as Pick<Agent, "id" | "scope" | "color">;
    expect(formColor(personal)).toBe("sky");
    expect(formColor({ ...personal, color: undefined })).toMatch(new RegExp(`^(${AGENT_COLORS.join("|")})$`));
    expect(formColor({ ...personal, scope: "team" })).toBeUndefined();
  });

  it("saving sends the colour only when it changed", () => {
    const before = { ...values, color: "rose" as const };
    expect(colorChange({ ...before, color: "amber" }, before)).toEqual({ color: "amber" });
    expect(colorChange(before, before)).toEqual({});
    expect(colorChange(values, values)).toEqual({});
  });
});
