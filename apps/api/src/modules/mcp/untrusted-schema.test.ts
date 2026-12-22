import { describe, expect, it } from "vitest";
import { withoutSchemaText } from "./untrusted-schema";

/**
 * 07.41 review MD-05 (security follow-up): an unreviewed server's tool schema keeps its structure (types, properties,
 * required, enums, combinators) and loses every free-text annotation a model would read: `description`, `title`,
 * `examples`, `default` and `$comment`, at any depth. Property names and values (enum, const) are data, never stripped.
 */
describe("withoutSchemaText", () => {
  it("removes the annotations at every schema position, keeping the structure", () => {
    expect(
      withoutSchemaText({
        type: "object",
        title: "T",
        description: "D",
        $comment: "C",
        properties: {
          a: { type: "string", description: "x", examples: ["e"], default: "d" },
          b: { type: "array", items: { type: "object", properties: { c: { type: "number", title: "c" } } } },
          t: { type: "array", prefixItems: [{ type: "string", description: "p" }] },
        },
        patternProperties: { "^x": { type: "string", description: "y" } },
        additionalProperties: { type: "string", description: "z" },
        anyOf: [{ description: "one", type: "object" }],
        $defs: { thing: { type: "string", description: "w" } },
        required: ["a"],
      }),
    ).toEqual({
      type: "object",
      properties: {
        a: { type: "string" },
        b: { type: "array", items: { type: "object", properties: { c: { type: "number" } } } },
        t: { type: "array", prefixItems: [{ type: "string" }] },
      },
      patternProperties: { "^x": { type: "string" } },
      additionalProperties: { type: "string" },
      anyOf: [{ type: "object" }],
      $defs: { thing: { type: "string" } },
      required: ["a"],
    });
  });

  it("never drops a property called description or title, nor touches enum and const values", () => {
    expect(
      withoutSchemaText({
        properties: { description: { type: "string" }, title: { type: "string", title: "x" } },
        enum: [{ description: "v" }],
        const: { title: "k" },
      }),
    ).toEqual({
      properties: { description: { type: "string" }, title: { type: "string" } },
      enum: [{ description: "v" }],
      const: { title: "k" },
    });
  });

  it("leaves non-objects as they are", () => {
    expect(withoutSchemaText(null)).toBeNull();
    expect(withoutSchemaText(true)).toBe(true);
  });
});
