import { BadgeCheck, CircleHelp, Lightbulb, Link, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/tooltip";

const levels = {
  verified: { label: "Verified", icon: BadgeCheck, variant: "success" },
  supported: { label: "Supported", icon: Link, variant: "outline" },
  inferred: { label: "Inferred", icon: Lightbulb, variant: "secondary" },
  unresolved: { label: "Unresolved", icon: CircleHelp, variant: "warning" },
} as const;

export type EvidenceLevel = keyof typeof levels;

export function isEvidenceLevel(value: unknown): value is EvidenceLevel {
  return typeof value === "string" && Object.hasOwn(levels, value);
}

export function EvidenceBadge({ level }: { level: EvidenceLevel }) {
  const { label, icon: Icon, variant } = levels[level];
  return (
    <Badge data-testid="research-level" data-level={level} variant={variant}>
      <Icon aria-hidden />
      {label}
    </Badge>
  );
}

const UNVERIFIED = "This text wasn't found in the cited page.";
export function UnverifiedQuoteMark() {
  return (
    <Tooltip content={UNVERIFIED}>
      <Badge variant="warning" data-testid="research-unverified">
        <TriangleAlert aria-hidden />
        Unverified quote<span className="sr-only">. {UNVERIFIED}</span>
      </Badge>
    </Tooltip>
  );
}
