"use client";

import { Mic } from "lucide-react";
import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Dictation } from "@/lib/use-dictation";

/**
 * Phase 35-25 (D-19; UI-SPEC § 1.5): voice first on the onboarding stage. People give far more context speaking, so
 * while dictation is on (the composer's one rule, `voiceLeadShown`) the answer area leads with a large "Answer by
 * voice" that starts the composer's own dictation, the line that says why, and "I'd rather type" one tap below. The
 * recording, transcribing and review states are the composer's (`DictationBar`, the field): nothing here records,
 * stores or sends audio, and a transcript is only ever sent by the person's Send (ADR-0052).
 */

export interface StageVoiceCopy {
  voiceStart: string;
  voiceLine: string;
  voiceType: string;
}

export function StageVoiceLead({
  dictation,
  copy,
  onType,
}: {
  dictation: Dictation;
  copy: StageVoiceCopy;
  onType: () => void;
}) {
  return (
    <div
      data-testid="stage-voice-lead"
      className="flex flex-col items-center gap-2 px-1 pt-3 pb-1 text-center sm:pt-4"
    >
      <span className="relative inline-flex w-full justify-center sm:w-auto">
        {/* A soft halo that breathes behind the primary; still under reduced motion. */}
        <span
          aria-hidden
          className="-inset-1.5 pointer-events-none absolute rounded-full bg-primary/15 blur-md motion-safe:animate-pulse"
        />
        <Button
          type="button"
          size="lg"
          data-testid="stage-voice-start"
          onClick={dictation.toggle}
          className="relative h-12 w-full gap-2.5 rounded-full px-6 font-semibold text-[15px] shadow-md shadow-primary/25 has-[>svg]:px-6 sm:w-auto sm:min-w-[16rem]"
        >
          <Mic className="size-5" strokeWidth={2.2} />
          {copy.voiceStart}
        </Button>
      </span>
      <p className="mt-1 max-w-[34ch] text-balance text-muted-foreground text-sm leading-normal">
        {copy.voiceLine}
      </p>
      <Button
        type="button"
        variant="link"
        data-testid="stage-voice-type"
        onClick={onType}
        className="min-h-11 text-sm lg:min-h-9"
      >
        {copy.voiceType}
      </Button>
    </div>
  );
}

/** The sessionStorage key that remembers "I'd rather type" for one interview. */
export const stageTypingKey = (agentId: string, conversationId: string) =>
  `ocw.stage.typing/${agentId}/${conversationId}`;

function readTyping(key: string): boolean {
  try {
    return globalThis.sessionStorage?.getItem(key) === "1";
  } catch {
    return false;
  }
}

/**
 * "I'd rather type", remembered for the rest of this interview (this agent and conversation) in sessionStorage. A
 * storage failure keeps the choice in memory for this visit.
 */
export function useStageTyping(agentId: string, conversationId: string): [boolean, () => void] {
  const key = stageTypingKey(agentId, conversationId);
  const [state, setState] = useState(() => ({ key, typing: readTyping(key) }));
  const current = state.key === key ? state : { key, typing: readTyping(key) };
  if (current !== state) setState(current);
  const choose = useCallback(() => {
    try {
      globalThis.sessionStorage?.setItem(key, "1");
    } catch {
      // Kept in memory below.
    }
    setState({ key, typing: true });
  }, [key]);
  return [current.typing, choose];
}
