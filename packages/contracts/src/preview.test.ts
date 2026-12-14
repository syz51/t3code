import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { PreviewAutomationActInputs } from "./previewAutomation.ts";

describe("PreviewAutomationActInputs.type", () => {
  const decodeType = Schema.decodeUnknownSync(PreviewAutomationActInputs.type);

  it("accepts either literal text or a secretRef, never both or neither", () => {
    expect(decodeType({ locator: "#email", text: "ada@example.com" })).toEqual({
      locator: "#email",
      text: "ada@example.com",
    });
    expect(
      decodeType({
        locator: "#password",
        secretRef: "secret-ref:0123456789abcdef0123456789abcdef",
        clear: true,
      }),
    ).toEqual({
      locator: "#password",
      secretRef: "secret-ref:0123456789abcdef0123456789abcdef",
      clear: true,
    });
    expect(() => decodeType({ locator: "#password" })).toThrow();
    expect(() =>
      decodeType({
        locator: "#password",
        text: "literal",
        secretRef: "secret-ref:0123456789abcdef0123456789abcdef",
      }),
    ).toThrow();
    expect(() => decodeType({ locator: "#password", secretRef: "   " })).toThrow();
  });
});
