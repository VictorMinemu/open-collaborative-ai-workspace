import type { WebQuestionKind } from "@ocw/contracts";
import { foldText } from "./text";

/** Only a hint for the provider order. No language model, network or membership data. */
export function classifyQuestion(query: string, requested?: WebQuestionKind, language?: string) {
  const q = foldText(query);
  const spanish =
    /[¿¡ñáéíóú]|\b(?:quien|donde|es|fue|ley|boe|hoy|noticias|cuando|que|del|para|como|de|la|el|los|las)\b/iu.test(
      query,
    );
  const lang: "es" | "en" = language?.startsWith("es")
    ? "es"
    : language?.startsWith("en")
      ? "en"
      : spanish
        ? "es"
        : "en";
  const place = /\b(?:donde (?:esta|queda|se encuentra)|where (?:is|are)|ubicacion de|location of)\b/u.test(
    q,
  );
  function detect(): WebQuestionKind {
    if (/\b(?:boe|ley|decreto|real decreto|reglamento|legislacion|orden ministerial|leyes)\b/u.test(q))
      return "legal_es";
    if (
      /\b(?:npm|pnpm|nodejs|javascript|typescript|git|github|api|stack ?overflow|pypi|python|sql|error|exception|rust|docker|compiler|webpack|reactjs|eresolve|codebase|programacion)\b/u.test(
        q,
      )
    )
      return "code";
    if (
      /\b(?:arxiv|pubmed|crossref|doi|paper|papers|clinical trial|meta.analysis|estudio cientifico|ensayo clinico|investigacion|research|journal|academic)\b/u.test(
        q,
      )
    )
      return "research";
    if (
      /\b(?:noticias?|news|actualidad|last week|ultima hora|ultimas|breaking|today|hoy|ayer|recent events)\b/u.test(
        q,
      )
    )
      return "news";
    if (
      place ||
      /\b(?:quien (?:fue|es)|who (?:is|was)|que (?:es|fue)|what (?:is|was)|cuando|when (?:did|was)|capital (?:de|of)|wikipedia|definicion|biografia)\b/u.test(
        q,
      )
    )
      return "quick_fact";
    return "general";
  }
  const kind = requested ?? detect();
  return { kind, lang, placeHint: kind === "quick_fact" && place };
}
