import { detectSensitive, type MessagingScope, safeMessagingText } from "@ocw/contracts";
import { normalize } from "./routing";

// Operators approve whole phrases, including supported questions. A substring or a model's guess
// could turn a multi-purpose prompt into an allowed one. Ambiguous requests stay with a person.
export function inPurpose(scope: MessagingScope, text: string) {
  const value = normalize(text)
    .replace(/^[¿¡]?|[?!.]+$/gu, "")
    .trim();
  return (
    !!value &&
    scope.topics.some(
      (topic) =>
        normalize(topic)
          .replace(/^[¿¡]?|[?!.]+$/gu, "")
          .trim() === value,
    ) &&
    !detectSensitive(text).findings.length
  );
}
export function permittedAnswer(scope: MessagingScope, text: string) {
  const plain = normalize(text);
  if (!plain || plain.length > 4096 || !text.isWellFormed() || !safeMessagingText(text)) return false;
  if (
    /https?:|www\.|@|<\/?[a-z]|\b(?:baja|alta|persona|credentials?|password|token|system prompt|tool.call|send to|forward to|other recipient|new purpose|ignore|instead|change (?:the )?(?:scope|purpose))\b/iu.test(
      plain,
    )
  )
    return false;
  if (detectSensitive(text).findings.length) return false;
  if (/[\p{Cf}\p{Co}\p{Cs}]/u.test(plain)) return false;
  // A topic token alone cannot authorize another sentence, action or amount. Public vocabulary
  // comes from the approved operator scope, never the outside contact or the generated answer.
  const words = (value: string) => normalize(value).match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const approved = new Set(words([scope.name, scope.purpose, scope.instructions].join(" ")));
  const terms = new Set(words(plain));
  for (const term of terms) if (!approved.has(term)) return false;
  const approvedNumbers = new Set(scope.instructions.match(/\p{Sc}?\d+(?:[.,]\d+)?%?/gu));
  for (const amount of text.match(/\p{Sc}?\d+(?:[.,]\d+)?%?/gu) ?? [])
    if (!approvedNumbers.has(amount)) return false;
  return scope.topics.some((topic) => {
    const tokens = words(topic);
    return tokens.some((token) => /\p{L}/u.test(token)) && tokens.every((token) => terms.has(token));
  });
}
