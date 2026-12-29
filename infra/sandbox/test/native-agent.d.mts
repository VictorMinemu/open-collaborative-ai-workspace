export function headlessShell(): string | null;
export class NativeAgent {
  constructor(opts: { sitePort: number; executable?: string | null });
  readonly stdout: string;
  readonly stderr: string;
  call(
    op: string,
    input?: Record<string, unknown>,
  ): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message?: string } }>;
  /** What a container restart does to the browser: killed, nothing kept, then a new one. */
  restart(): Promise<void>;
  close(): Promise<void>;
}
