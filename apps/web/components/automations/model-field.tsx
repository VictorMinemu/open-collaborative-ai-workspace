"use client";

import {
  type AllowedModel,
  type AutomationModel,
  ModelProviderKind,
  modelLabel,
  providerShortLabel,
} from "@ocw/contracts";
import { modelKey } from "@/components/bots/bot-form";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { useModels } from "@/lib/bots-queries";
import { MODEL_FORCES_NEW_CHAT } from "./target-picker";
import type { WhenKindValue } from "./when-kind";

/** The select value of the default: the agent's (or the bot's) own model, sent as no `model` at all. */
export const MODEL_DEFAULT = "default";

const FORCED_NOTE = "A model of its own needs its own chat, so each run opens a new chat.";
const HINT = "Runs use this model only. If it stops being allowed, the run is skipped and you get a notice.";

const sameModel = (a: { provider: string; modelId: string }, b: { provider: string; modelId: string }) =>
  a.provider === b.provider && a.modelId === b.modelId;

/** A model's name from the catalog ("GPT-5.2"), or its id for a provider the catalog doesn't know. */
function labelOf(m: AutomationModel): string {
  const provider = ModelProviderKind.safeParse(m.provider);
  return provider.success ? modelLabel(provider.data, m.modelId) : m.modelId;
}

function providerOf(provider: string): string {
  const p = ModelProviderKind.safeParse(provider);
  return p.success ? providerShortLabel(p.data) : provider;
}

/** The select value of a choice back to the request's `{ provider, modelId }`; null for the default. */
export function modelOf(value: string): AutomationModel | null {
  if (value === MODEL_DEFAULT) return null;
  const idx = value.indexOf("::");
  return idx > 0 ? { provider: value.slice(0, idx), modelId: value.slice(idx + 2) } : null;
}

export interface ModelOption {
  value: string;
  label: string;
  /** Right-aligned: the provider (and "default" for the catalog's recommended one); the default item's own model. */
  caption: string;
  notAllowed: boolean;
}

/**
 * The Model items (UI-SPEC § 8.3): first the default, "The agent's model" (team bots: "The bot's model") with the bot's
 * current model as its caption, then the organization's allowed catalog, then a saved model the catalog no longer has,
 * kept selectable as "{label} (no longer allowed)" so the form shows what is stored.
 */
export function modelOptionsOf(i: {
  catalog: readonly AllowedModel[];
  saved: AutomationModel | null;
  personal: boolean;
  botModel: AutomationModel | null;
}): ModelOption[] {
  const out: ModelOption[] = [
    {
      value: MODEL_DEFAULT,
      label: i.personal ? "The agent's model" : "The bot's model",
      caption: i.botModel ? `${labelOf(i.botModel)} · ${providerOf(i.botModel.provider)}` : "",
      notAllowed: false,
    },
    ...i.catalog.map((m) => ({
      value: modelKey(m.provider, m.modelId),
      label: m.label,
      caption: `${providerOf(m.provider)}${m.isDefault ? " · default" : ""}`,
      notAllowed: false,
    })),
  ];
  const saved = i.saved;
  if (saved && !i.catalog.some((m) => sameModel(m, saved))) {
    out.push({
      value: modelKey(saved.provider, saved.modelId),
      label: `${labelOf(saved)} (no longer allowed)`,
      caption: providerOf(saved.provider),
      notAllowed: true,
    });
  }
  return out;
}

export interface ModelFieldState {
  /** The reason "Always the same chat" is disabled and A new chat each run is forced; null when nothing is forced. */
  forcedNewChat: string | null;
  /** The line under the Model select that repeats it. */
  note: string | null;
  /** The chosen model is not in the loaded catalog (a saved one the organization removed). */
  notAllowed: boolean;
  error: string | null;
}

/**
 * What a model choice does to the form (D-15, D-24, UI-SPEC § 8.3): a model of its own needs a new chat each run, so on
 * a DM target it forces A new chat each run and disables Always the same chat with its reason; other targets own their
 * session per run, and Before a date already opens a chat per card (D-34), so nothing is forced there. A chosen model
 * missing from the loaded catalog is no longer allowed: the field says so and saving needs another choice.
 */
export function modelFieldStateOf(i: {
  model: AutomationModel | null;
  targetKind: string;
  whenKind?: WhenKindValue | undefined;
  /** The allowed catalog; undefined while it loads (nothing is judged then). */
  catalog?: readonly AllowedModel[] | undefined;
  personal?: boolean | undefined;
}): ModelFieldState {
  const model = i.model;
  const forced = !!model && i.targetKind === "dm" && i.whenKind !== "board_date";
  const notAllowed = !!model && !!i.catalog && !i.catalog.some((m) => sameModel(m, model));
  return {
    forcedNewChat: forced ? MODEL_FORCES_NEW_CHAT : null,
    note: forced ? FORCED_NOTE : null,
    notAllowed,
    error: notAllowed
      ? `Pick another model or use ${i.personal === false ? "the bot's" : "the agent's"} model.`
      : null,
  };
}

/**
 * Model (07.24 D-15, D-24, UI-SPEC § 8.3): the bot form's Select markup, the default first, then the bot catalog from
 * `useModels()`. The editor renders it only while `GET /automations/options` says `modelPerAutomation` and only where the
 * API takes a model (a personal agent's run into its chats, a new chat each run). The web handles `{ provider,
 * modelId }` only; the API checks the catalog at save and again at every run.
 */
export function ModelField({
  value,
  onChange,
  bot,
  saved,
  targetKind,
  whenKind,
  error,
  disabled,
}: {
  value: AutomationModel | null;
  onChange: (next: AutomationModel | null) => void;
  bot: { personal: boolean; model: AutomationModel | null };
  /** The stored model (kept selectable when the catalog no longer has it); null for a new automation. */
  saved: AutomationModel | null;
  targetKind: string;
  whenKind?: WhenKindValue | undefined;
  /** An API refusal on save (`model_not_allowed`), shown under the field. */
  error?: string | undefined;
  disabled?: boolean | undefined;
}) {
  const models = useModels();
  const catalog = models.data?.models;
  const options = modelOptionsOf({
    catalog: catalog ?? [],
    saved: saved ?? (value && !catalog ? value : null),
    personal: bot.personal,
    botModel: bot.model,
  });
  const state = modelFieldStateOf({ model: value, targetKind, whenKind, catalog, personal: bot.personal });
  const shown = error ?? state.error ?? undefined;
  const id = "automation-model";
  const selected = value ? modelKey(value.provider, value.modelId) : MODEL_DEFAULT;
  return (
    <div className="grid gap-2" data-testid="automation-model">
      <FormField id={id} label="Model" error={shown} hint={HINT}>
        <Select
          items={options.map((o) => ({ value: o.value, label: o.label }))}
          value={options.some((o) => o.value === selected) ? selected : null}
          onValueChange={(v) => v && onChange(modelOf(String(v)))}
          disabled={disabled}
        >
          <SelectTrigger
            id={id}
            data-testid="automation-model-select"
            placeholder={value ? labelOf(value) : options[0]?.label}
            aria-invalid={!!shown}
            aria-describedby={describedBy(id, shown, HINT)}
            className="max-lg:h-11"
          />
          <SelectContent>
            {options.map((o) => (
              <SelectItem key={o.value} value={o.value} className="max-lg:min-h-11">
                <span className="flex w-full items-center justify-between gap-3">
                  <span>{o.label}</span>
                  {o.caption ? <span className="text-muted-foreground text-xs">{o.caption}</span> : null}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FormField>
      {state.note ? (
        <p className="text-[13px]" data-testid="automation-model-note">
          {state.note}
        </p>
      ) : null}
    </div>
  );
}
