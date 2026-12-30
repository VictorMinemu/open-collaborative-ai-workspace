"use client";

import type { ModelCheck, ModelProvider, ProviderCatalogEntry } from "@ocw/contracts";
import { ChevronDown, Plug, Plus, X } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { ModelCheckBar, type ModelRow, modelRows } from "./model-check";

const MARKS: Record<string, { className: string; text: string }> = {
  anthropic: { className: "bg-[#d97757] text-white", text: "A" },
  openai: { className: "bg-foreground text-background", text: "O" },
  openrouter: { className: "bg-indigo-500 text-white", text: "R" },
  "openai-compatible": { className: "bg-muted text-muted-foreground", text: "" },
  "openai-codex": { className: "bg-emerald-700 text-white text-[11px] tracking-tight", text: "GPT" },
};

/**
 * The METERED label of an API-key provider (P-11): every AI chat and bot turn on an organization key is billed to
 * the organization. Same look as the AI chat model picker's badge.
 */
export function MeteredBadge({ className }: { className?: string }) {
  return (
    <span
      data-testid="provider-metered"
      title="Billed to your organization"
      className={cn(
        "inline-flex h-[18px] shrink-0 items-center rounded-[5px] border border-amber-600/40 px-1 font-semibold text-[10px] text-amber-700 leading-none tracking-wide dark:border-amber-400/35 dark:text-amber-300/90",
        className,
      )}
    >
      METERED
    </span>
  );
}

export function ProviderMark({ provider }: { provider: string }) {
  const m = MARKS[provider] ?? { className: "bg-muted", text: "?" };
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-10 shrink-0 items-center justify-center rounded-xl font-bold text-base shadow-xs",
        m.className,
      )}
    >
      {m.text || <Plug className="size-4" />}
    </span>
  );
}

/** Above this many models behind "more", a filter comes with them. */
const FILTER_FROM = 12;

/**
 * Allowed-model toggles for a connected provider (API key or subscription): what the daily check found plus what the
 * build knows (ADR-0187), and a model by its id for whatever neither has.
 */
export function AllowedModels({
  entry,
  provider,
  check = null,
  onChange,
  customPlaceholder,
  initialMore = false,
}: {
  entry: ProviderCatalogEntry;
  provider: ModelProvider;
  /** Null for a provider whose models are only added by hand. */
  check?: ModelCheck | null;
  onChange: (allowedModels: string[], message?: string) => void;
  customPlaceholder: string;
  initialMore?: boolean;
}) {
  const [custom, setCustom] = useState("");
  const [open, setOpen] = useState(initialMore);
  const [filter, setFilter] = useState("");
  const { shown, more } = modelRows(entry, provider.allowedModels, check);
  const allowed = new Set(provider.allowedModels);
  const words = filter.trim().toLowerCase();
  const found = words ? more.filter((m) => `${m.label} ${m.id}`.toLowerCase().includes(words)) : more;

  function toggle(id: string, on: boolean) {
    onChange(on ? [...allowed, id] : [...allowed].filter((m) => m !== id));
  }

  function addCustom(e: FormEvent) {
    e.preventDefault();
    const id = custom.trim();
    if (!id || allowed.has(id)) return;
    setCustom("");
    onChange([...allowed, id], `${id} allowed`);
  }

  return (
    <div className="grid gap-1.5">
      <span className="font-medium text-[11px] text-muted-foreground uppercase tracking-wider">
        Allowed models
      </span>
      <span data-testid="allowed-models-help" className="-mt-1 text-muted-foreground text-xs">
        {entry.authMode === "subscription"
          ? "These models are available to bots."
          : "These models are available to AI chats and bots."}
      </span>
      {check ? <ModelCheckBar entry={entry} check={check} /> : null}
      <ul className="grid gap-1 sm:grid-cols-2">
        {shown.map((m) => (
          <ModelItem key={m.id} model={m} onToggle={toggle} />
        ))}
      </ul>
      {more.length > 0 ? (
        <>
          <Button
            variant="ghost"
            size="sm"
            className="justify-self-start"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            data-testid={`more-models-${entry.provider}`}
          >
            <ChevronDown className={cn("transition-transform", open && "rotate-180")} />
            {open ? "Hide the rest" : `${more.length} more available`}
          </Button>
          {open ? (
            <>
              {more.length > FILTER_FROM ? (
                <Input
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Find a model"
                  aria-label="Find a model"
                  className="h-8 text-[13px]"
                />
              ) : null}
              <ul className="grid max-h-80 gap-1 overflow-y-auto sm:grid-cols-2">
                {found.map((m) => (
                  <ModelItem key={m.id} model={m} onToggle={toggle} />
                ))}
              </ul>
              {found.length === 0 ? (
                <p className="text-muted-foreground text-xs">No model matches “{filter.trim()}”.</p>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
      <form onSubmit={addCustom} className="mt-1 flex gap-2">
        <Input
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          placeholder={customPlaceholder}
          aria-label="Custom model id"
          className="h-8 font-mono text-[12.5px]"
        />
        <Button type="submit" variant="outline" size="sm" disabled={!custom.trim()}>
          <Plus /> Add
        </Button>
      </form>
    </div>
  );
}

function ModelItem({ model, onToggle }: { model: ModelRow; onToggle: (id: string, on: boolean) => void }) {
  return (
    <li className="min-w-0">
      <div className="flex h-full items-center justify-between gap-3 rounded-lg border bg-background px-3 py-2">
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn("truncate font-medium text-[13px]", model.custom && "font-mono text-[12.5px]")}
            >
              {model.label}
            </span>
            {model.isNew ? (
              <Badge variant="brand" data-testid={`new-${model.id}`}>
                New
              </Badge>
            ) : null}
          </span>
          {model.warning ? (
            <span className="block text-amber-700 text-xs dark:text-amber-300">{model.warning}</span>
          ) : (
            <span className="block truncate text-muted-foreground text-xs">{model.hint}</span>
          )}
        </span>
        {model.custom ? (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Remove ${model.id}`}
            onClick={() => onToggle(model.id, false)}
          >
            <X />
          </Button>
        ) : (
          <Switch
            checked={model.allowed}
            onCheckedChange={(v) => onToggle(model.id, v)}
            aria-label={`Allow ${model.label}`}
            data-testid={`allow-${model.id}`}
          />
        )}
      </div>
    </li>
  );
}
