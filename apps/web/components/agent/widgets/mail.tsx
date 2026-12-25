import { type ChatWidget, WidgetMailDraft } from "@ocw/contracts";
import { Check, Copy, Mail } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { language } from "../today/language";

export function emailLink(draft: WidgetMailDraft) {
  const checked = WidgetMailDraft.safeParse(draft);
  if (!checked.success || !checked.data.to || !draft.body.isWellFormed() || !draft.subject.isWellFormed())
    return null;
  const { to, subject, body } = checked.data;
  const [name, domain] = to.split("@");
  return `mailto:${encodeURIComponent(name!)}@${domain}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.replace(/\r\n?|\n/g, "\r\n"))}`;
}
function Draft({ draft, prompt, spanish }: { draft: WidgetMailDraft; prompt: string; spanish: boolean }) {
  const say = language(spanish);
  const [to, setTo] = useState(() =>
    prompt.split(/[^\p{L}\p{N}.@_+%'-]+/u).some((word) => word.replace(/\.$/, "") === draft.to)
      ? draft.to
      : "",
  );
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [copied, setCopied] = useState<"done" | "error" | null>(null);
  const link = emailLink({ to, subject, body });
  const input =
    "w-full min-w-0 rounded-md bg-transparent p-1 text-base text-foreground focus-visible:outline-2 focus-visible:outline-ring sm:text-sm";
  return (
    <div className="space-y-3 text-sm" data-testid="widget-draft">
      <label className="flex items-center gap-3 border-b pb-2 text-muted-foreground">
        {say("Para", "To")}
        <input
          type="email"
          value={to}
          placeholder={say("Dirección de correo", "Email address")}
          onChange={(e) => setTo(e.target.value)}
          className={input}
          maxLength={254}
        />
      </label>
      <label className="flex items-center gap-3 border-b pb-2 text-muted-foreground">
        {say("Asunto", "Subject")}
        <textarea
          rows={1}
          className={`${input} field-sizing-content resize-none font-medium`}
          value={subject}
          onChange={(e) => setSubject(e.target.value.replace(/[\r\n]+/g, " "))}
          maxLength={200}
        />
      </label>
      <textarea
        aria-label={say("Mensaje", "Message")}
        value={body}
        className={`${input} field-sizing-content min-h-32 max-h-96 resize-y leading-relaxed`}
        maxLength={6000}
        onChange={(e) => {
          setBody(e.target.value);
          setCopied(null);
        }}
      />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          disabled={!body.trim()}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(body);
              setCopied("done");
            } catch {
              setCopied("error");
            }
          }}
        >
          {copied === "done" ? <Check /> : <Copy />}
          {copied === "done" ? say("Copiado", "Copied") : say("Copiar", "Copy")}
        </Button>
        <Button
          size="sm"
          disabled={!link}
          onClick={() => {
            if (link) window.location.href = link;
          }}
        >
          <Mail />
          {say("Abrir en correo", "Open in mail")}
        </Button>
      </div>
      {copied === "error" && (
        <p role="alert">
          {say("Selecciona y copia el texto manualmente.", "Select and copy the text manually.")}
        </p>
      )}
      {to && !link && (
        <p role="alert">
          {say(
            "Revisa la dirección, el asunto y el mensaje. Evita incluir secretos.",
            "Check the address, subject and message. Leave out secrets.",
          )}
        </p>
      )}
    </div>
  );
}
export function MailDrafts({
  widget,
  prompt,
  spanish,
}: {
  widget: Extract<ChatWidget, { source: "mail" }>;
  prompt: string;
  spanish: boolean;
}) {
  return (
    <div className="divide-y">
      {widget.drafts.map((draft, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: immutable drafts can be identical within one message.
        <div key={`${draft.to}-${draft.subject}-${i}`} className="py-5 first:pt-0 last:pb-0">
          <Draft draft={draft} prompt={prompt} spanish={spanish} />
        </div>
      ))}
    </div>
  );
}
