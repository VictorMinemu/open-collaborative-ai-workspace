import { Mail } from "lucide-react";
import { cn } from "@/lib/utils";
import { untrustedNodes } from "./untrusted-text";

export { emailAction } from "@/lib/email-revision";

type ProviderProps = { name: string; className?: string };

/** Keep the configured service name visible. Never fetch an image from a supplied URL. */
export function EmailProviderIcon({
  name,
  className,
  fallback: Fallback = Mail,
}: ProviderProps & { fallback?: typeof Mail }) {
  const size = cn("size-4 shrink-0", className);
  switch (name.trim().toLowerCase()) {
    case "gmail":
    case "google mail":
      return (
        <svg aria-hidden className={size} viewBox="0 0 24 24">
          <path fill="#4285f4" d="M1 6v13q0 2 2 2h3V9z" />
          <path fill="#34a853" d="M23 6v13q0 2-2 2h-3V9z" />
          <path fill="#ea4335" d="m6 5 6 4.5L18 5v6l-6 4.5L6 11z" />
          <path fill="#c5221f" d="M1 7.25V5.7C1 3 3.5 3 5 4.25L6 5v6z" />
          <path fill="#fbbc04" d="M23 7.25V5.7c0-2.7-2.5-2.7-4-1.45L18 5v6z" />
        </svg>
      );
    case "outlook":
    case "microsoft outlook":
    case "outlook (microsoft 365)":
      return (
        <svg aria-hidden className={size} viewBox="0 0 24 24">
          <rect x="6" y="2" width="16" height="19" rx="2" fill="#0983d8" />
          <path d="M6 9h17v11H6z" fill="#43b6ed" />
          <path d="m6 9 8 6 9-6v11H6z" fill="#185bb7" />
          <rect x="0" y="6" width="13" height="13" rx="2" fill="#0954aa" />
          <ellipse cx="6.5" cy="12.5" rx="3" ry="3.6" fill="none" stroke="white" strokeWidth="1.6" />
        </svg>
      );
    default:
      return <Fallback aria-hidden className={size} />;
  }
}

export function EmailProvider({ name, className }: ProviderProps) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      <EmailProviderIcon name={name} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{untrustedNodes(name)}</span>
    </span>
  );
}
