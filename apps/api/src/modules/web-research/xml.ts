import { z } from "zod";
import { parseDom } from "./reader/dom";

const entry = z.strictObject({
  id: z.string(),
  title: z.string(),
  link: z.string(),
  summary: z.string(),
  published: z.string(),
});
export type FeedEntry = z.infer<typeof entry>;
export async function parseFeedXml(xml: string): Promise<FeedEntry[] | null> {
  if (Buffer.byteLength(xml) > 1024 * 1024) return null;
  const result = await parseDom("atom", Buffer.from(xml));
  if (result.kind !== "answer") return null;
  const parsed = z.array(entry).max(100).safeParse(result.value);
  return parsed.success ? parsed.data : null;
}
