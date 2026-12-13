"use client";

import type { SkillSourceView } from "@ocw/contracts";
import { type ReactNode, useId, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { isBuiltinDetail, type SkillPageDetail } from "./skill-page";

/**
 * "About this skill" (07.27 D-01, D-16, D-55; UI-SPEC § 2.3; S2, C1): the facts of the version shown, in the fixed
 * order Name, Description, Version, Allowed tools, License, Compatibility, Metadata, Files, Source, Other fields, each
 * only when present. Every value is text the skill's author or an import wrote: a text node, never markup and never a
 * link (the Source is plain text, C1). Allowed tools narrow a turn's tools, never add any (D-55).
 */

export const SKILL_FACTS_COPY = {
  heading: "About this skill",
  nameHint: (name: string) => `Type /${name} to use it in a chat.`,
  allowedTools: "When this skill is used, the turn can only use these tools.",
  pinned: "Pinned by you",
  show: "Show",
  hide: "Hide",
} as const;

/** The facts as the panel shows them (from a store skill's answer or a built-in one). */
export interface SkillFactsModel {
  name: string;
  description: string;
  version?: { version: string; label: "stable" | "candidate" | null; pinnedByYou: boolean };
  allowedTools: readonly string[];
  license?: string;
  compatibility?: string;
  metadata?: Readonly<Record<string, string>>;
  fileCount?: number;
  scriptCount?: number;
  source?: SkillSourceView;
  otherKeys: Readonly<Record<string, string>>;
}

const isScript = (path: string) => path.startsWith("scripts/");

export function factsOf(detail: SkillPageDetail): SkillFactsModel {
  if (isBuiltinDetail(detail)) {
    return {
      name: detail.name,
      description: detail.description,
      allowedTools: [],
      fileCount: detail.files.length,
      scriptCount: detail.files.filter(isScript).length,
      otherKeys: {},
    };
  }
  const { shown, stable, candidate, viewer, facts } = detail;
  return {
    name: detail.name,
    description: detail.description,
    version: {
      version: shown.version,
      label: stable?.seq === shown.seq ? "stable" : candidate?.seq === shown.seq ? "candidate" : null,
      pinnedByYou: viewer.pinnedVersion?.seq === shown.seq,
    },
    allowedTools: facts.allowedTools,
    license: facts.license,
    compatibility: facts.compatibility,
    metadata: facts.metadata,
    fileCount: facts.fileCount,
    scriptCount: facts.scriptCount,
    source: facts.source,
    otherKeys: facts.otherKeys,
  };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "github.com/acme/skills · main · 1a2b3c4" (Git) or the ZIP's file name; plain text (C1). */
export function sourceWords(source: SkillSourceView): string | null {
  if (source.kind === "zip") return source.filename ?? null;
  const where = [source.host, source.path].filter(Boolean).join("/");
  const parts = [where, source.ref, source.commit?.slice(0, 7)].filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3">
      <dt className="pt-px text-[11.5px] text-muted-foreground">{term}</dt>
      <dd className="min-w-0 break-words text-[13.5px] leading-5">{children}</dd>
    </div>
  );
}

export function SkillFacts({
  facts,
  installedReader = false,
  className,
}: {
  facts: SkillFactsModel;
  /** The viewer has it installed: the Name fact adds the `/name` hint. */
  installedReader?: boolean;
  className?: string;
}) {
  const [showOther, setShowOther] = useState(false);
  const otherId = useId();
  const metadata = Object.entries(facts.metadata ?? {});
  const other = Object.entries(facts.otherKeys);
  const source = facts.source ? sourceWords(facts.source) : null;
  const { version } = facts;
  return (
    <dl data-testid="skill-facts" className={cn("grid gap-2.5", className)}>
      <Fact term="Name">
        <span className="font-mono">{facts.name}</span>
        {installedReader ? (
          <span className="block text-muted-foreground text-xs">{SKILL_FACTS_COPY.nameHint(facts.name)}</span>
        ) : null}
      </Fact>
      <Fact term="Description">{facts.description}</Fact>
      {version ? (
        <Fact term="Version">
          <span className="font-mono">{version.version}</span>
          {version.label === "stable" ? " · Stable" : version.label === "candidate" ? " · Candidate" : null}
          {version.pinnedByYou ? (
            <span className="block text-muted-foreground text-xs">{SKILL_FACTS_COPY.pinned}</span>
          ) : null}
        </Fact>
      ) : null}
      {facts.allowedTools.length > 0 ? (
        <Fact term="Allowed tools">
          <ul aria-label="Allowed tools" className="flex flex-wrap gap-1">
            {facts.allowedTools.map((tool) => (
              <li key={tool} className="min-w-0 max-w-full">
                <Badge variant="outline" className="max-w-full font-mono">
                  <span className="truncate">{tool}</span>
                </Badge>
              </li>
            ))}
          </ul>
          <span className="mt-1 block text-muted-foreground text-xs">{SKILL_FACTS_COPY.allowedTools}</span>
        </Fact>
      ) : null}
      {facts.license ? <Fact term="License">{facts.license}</Fact> : null}
      {facts.compatibility ? <Fact term="Compatibility">{facts.compatibility}</Fact> : null}
      {metadata.length > 0 ? (
        <Fact term="Metadata">
          {metadata.map(([key, value]) => (
            <span key={key} className="block">
              <span className="font-mono text-xs">{key}</span>
              {`: ${value}`}
            </span>
          ))}
        </Fact>
      ) : null}
      {facts.fileCount !== undefined ? (
        <Fact term="Files">
          {plural(facts.fileCount, "file", "files")}
          {facts.scriptCount ? ` · ${plural(facts.scriptCount, "script", "scripts")}` : null}
        </Fact>
      ) : null}
      {source ? <Fact term="Source">{source}</Fact> : null}
      {other.length > 0 ? (
        <Fact term="Other fields">
          <span className="flex items-center gap-2">
            <span className="tabular-nums">{other.length}</span>
            <Button
              variant="link"
              size="sm"
              aria-expanded={showOther}
              aria-controls={otherId}
              onClick={() => setShowOther((v) => !v)}
              className="h-auto px-0 text-[13px] max-lg:min-h-11"
            >
              {showOther ? SKILL_FACTS_COPY.hide : SKILL_FACTS_COPY.show}
            </Button>
          </span>
          <span id={otherId} hidden={!showOther} className="block">
            {showOther
              ? other.map(([key, value]) => (
                  <span key={key} className="block whitespace-pre-wrap">
                    <span className="font-mono text-xs">{key}</span>
                    {`: ${value}`}
                  </span>
                ))
              : null}
          </span>
        </Fact>
      ) : null}
    </dl>
  );
}
