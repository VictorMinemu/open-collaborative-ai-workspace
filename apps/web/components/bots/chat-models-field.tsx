import { type AllowedModel, CHAT_MODELS_MAX, providerShortLabel } from "@ocw/contracts";

export function chatModelChange(value: string[] | undefined, original: string[] | undefined) {
  if (!value || (value.length === (original?.length ?? 0) && value.every((m) => original?.includes(m))))
    return {};
  return { chatModels: value };
}
const refOf = (model: AllowedModel) => `${model.provider}/${model.modelId}`;

export function ChatModelsField({
  name,
  models,
  defaultRef,
  value,
  onChange,
  readOnly = false,
}: {
  name: string;
  models: AllowedModel[];
  defaultRef: string;
  value: string[];
  onChange: (next: string[]) => void;
  readOnly?: boolean;
}) {
  const byRef = new Map(models.map((model) => [refOf(model), model]));
  const chosen = new Set([defaultRef, ...value]);
  const unavailable = value.filter((ref) => !byRef.has(ref));
  const current = byRef.get(defaultRef)?.label ?? defaultRef;
  const allowed = [...chosen]
    .filter((ref) => ref !== defaultRef && byRef.has(ref))
    .map((ref) => byRef.get(ref)?.label);
  if (readOnly)
    return (
      <p data-testid="bot-chat-models" className="text-muted-foreground text-sm">
        {allowed.length
          ? `People can pick: ${[current, ...allowed].join(", ")}.`
          : `People can pick only ${current}.`}
      </p>
    );
  return (
    <fieldset data-testid="bot-chat-models" className="grid min-w-0 gap-2">
      <legend className="font-medium text-sm">Models people may pick</legend>
      <div className="flex items-start justify-between gap-2 text-muted-foreground text-xs">
        <p>
          People can switch to these in their chats with {name}. {current} is always available.
        </p>
        <span className="shrink-0 tabular-nums" role="status">
          {chosen.size} of {CHAT_MODELS_MAX}
        </span>
      </div>
      <div className="scrollbar-thin max-h-56 overflow-y-auto rounded-lg border px-2">
        {[...new Set([defaultRef, ...unavailable, ...byRef.keys()])].map((ref) => {
          const m = byRef.get(ref);
          const fixed = ref === defaultRef;
          const checked = chosen.has(ref);
          return (
            <label
              key={ref}
              data-testid="bot-chat-model-option"
              data-model={ref}
              className="flex min-h-9 items-center gap-2 py-1 text-[13px] max-lg:min-h-11"
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={fixed || (!checked && chosen.size >= CHAT_MODELS_MAX)}
                className="size-4 shrink-0 accent-primary"
                onChange={(e) =>
                  onChange(
                    (e.target.checked ? [...value, ref] : value.filter((v) => v !== ref)).filter(
                      (v) => v !== defaultRef,
                    ),
                  )
                }
              />
              <span className="min-w-0 flex-1 break-words">
                {m?.label ?? ref}
                {m ? (
                  <span className="ml-1 text-muted-foreground text-xs">{providerShortLabel(m.provider)}</span>
                ) : null}
              </span>
              {fixed ? (
                <span className="text-muted-foreground text-xs">Always available</span>
              ) : !m ? (
                <span className="text-amber-700 text-xs dark:text-amber-300">
                  No longer allowed by your admin.
                </span>
              ) : m.isNew ? (
                <span className="text-primary text-xs">New</span>
              ) : null}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
