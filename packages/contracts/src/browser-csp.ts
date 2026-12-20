import { z } from "zod";

// Before the first object schema is built. Probing JIT with Function triggers an enforcing browser CSP
// violation even when the probe catches the exception. Other runtimes keep their normal parser.
if ("document" in globalThis) z.config({ jitless: true });
