import type { TurnModelView } from "@ocw/contracts";
import { TriangleAlert } from "lucide-react";

export function AnswerModelLine({ model }: { model?: TurnModelView }) {
  if (model?.fallback)
    return (
      <p
        data-testid="answer-model-fallback"
        className="mt-1 flex items-center gap-1 text-[12px] text-amber-700 dark:text-amber-300"
      >
        <TriangleAlert aria-hidden className="size-3 shrink-0" /> Model no longer allowed · using{" "}
        {model.defaultLabel ?? model.label}
      </p>
    );
  return model?.auto ? (
    <p data-testid="answer-model" className="mt-1 text-[12px] text-muted-foreground">
      Automatic · {model.label}
    </p>
  ) : null;
}
