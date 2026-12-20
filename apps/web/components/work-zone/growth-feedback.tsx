"use client";
import { FeedbackSelector } from "@/components/chat/feedback-selector";
import { type FeedbackChoice, type FeedbackSelection, stillAvailable } from "@/lib/growth-input";

export function WorkGrowthFeedback({
  canPrompt,
  ...props
}: {
  canPrompt: boolean;
  choices: readonly FeedbackChoice[];
  selected: FeedbackSelection | null;
  onChange: (next: FeedbackSelection | null) => void;
}) {
  if (
    !canPrompt ||
    !props.choices.length ||
    (props.selected && !stillAvailable(props.selected, props.choices))
  )
    return null;
  return (
    <div className="px-3 pt-2">
      <FeedbackSelector {...props} />
      {props.selected ? (
        <p className="pb-1 text-xs text-muted-foreground">Your feedback applies to this prompt only.</p>
      ) : null}
    </div>
  );
}
